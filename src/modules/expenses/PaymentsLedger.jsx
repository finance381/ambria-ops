import { useState, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { supabase } from '../../lib/supabase'
import { fetchAllRows } from '../../lib/fetchAll'
import { formatPoints, formatPointsPlain, formatDate, formatDateTime, matchesAmountQuery } from '../../lib/format'
import { useRealtime } from '../../lib/useRealtime'
import { scrollToTopOf } from '../../lib/scrollToTop'
import { hasPerm } from '../../lib/permissions'
import SearchField from '../../components/ui/SearchField'
import DescriptionNote from '../../components/ui/DescriptionNote'
import Icon from '../../components/ui/Icon'
import EventDatePicker from '../../components/ui/EventDatePicker'
import { CARD } from '../../lib/ui'
import { useExpenseDetailModal } from '../../hooks/useExpenseDetailModal.jsx'
import { useReferenceData } from '../../lib/referenceData.jsx'
import PaymentProofThumbs from '../../components/ledger/PaymentProofThumbs'
import { getReceiptUrl, isVoiceNotePath } from '../../lib/uploadHelper'
import CheckedStamp from '../../components/ui/CheckedStamp'
import EnteredMark from '../../components/ui/EnteredMark'
import { useBackButtonClose } from '../../lib/useBackButtonClose'
import HoverZoomThumb from '../../components/ui/HoverZoomThumb'

// Every real cash/bank movement in the system, from whichever source recorded it:
// money paid out (vendor payments/deductions, salary payments/adjustments, wallet-funded
// expense spend) and money collected in (event collections, extra-plate collections,
// expense refunds). Each source tags its rows with a payment mode (cash/bank) — entries
// with no mode aren't real money movement (e.g. plain point issuances) and are excluded here.
// The ledger chip palette, given as exact values rather than picked off a
// scale: a very light ground, a mid-tone hairline, and a dark word the icon
// takes its colour from. Six were specified; Vendor, Employee and the
// unknown-kind fallback needed one each, built the same way.
var TONE = {
  amber:  'bg-[#FFF7E6] border-[#FFD166] text-[#D97706]',
  violet: 'bg-[#F3EEFF] border-[#B9A3FF] text-[#6D3DF5]',
  green:  'bg-[#E6F7F1] border-[#34D399] text-[#065F46]',
  mint:   'bg-[#F0FDF4] border-[#86EFAC] text-[#16A34A]',
  red:    'bg-[#FDEEEE] border-[#FCA5A5] text-[#DC2626]',
  blue:   'bg-[#EEF4FF] border-[#93C5FD] text-[#2563EB]',
  teal:   'bg-[#EAF8FA] border-[#7DD3DC] text-[#0E7490]',
  plum:   'bg-[#FDF0FA] border-[#EFA8E0] text-[#A21CAF]',
  slate:  'bg-[#F5F7FA] border-[#CBD5E1] text-[#475569]',
}

// One shape for every chip: a pill, its own ground, and an icon that belongs
// to the word rather than sitting grey beside it.
var CHIP = 'inline-flex items-center gap-1.5 h-[24px] px-2.5 rounded-full border text-[11px] font-bold '
// The phone card's chips: a size down, so party, type and mode fit one line.
var CHIP_SM = 'inline-flex items-center gap-1 h-[22px] px-2 rounded-full border text-[10.5px] font-bold whitespace-nowrap '
var CHIP_NEUTRAL = TONE.slate

// Where the money sat, said the same way in the filter that asks for it and
// the chip that answers.
var MODE_META = {
  cash: { label: 'Cash', icon: 'banknote', tone: TONE.mint },
  bank: { label: 'Bank', icon: 'bank', tone: TONE.blue },
}

var TYPE_META = {
  vendor_payment:     { label: 'Vendor Payment',         direction: 'out', icon: 'creditCard', tone: TONE.red },
  vendor_deduction:   { label: 'Vendor Deduction',       direction: 'out', icon: 'minus',      tone: TONE.amber },
  salary_payment:     { label: 'Salary Payment',         direction: 'out', icon: 'wallet',     tone: TONE.red },
  salary_adjustment:  { label: 'Salary Adjustment',      direction: 'out', icon: 'minus',      tone: TONE.amber },
  collection:         { label: 'Event Collection',       direction: 'in',  icon: 'rupee',      tone: TONE.green },
  epc:                { label: 'Extra Plate Collection', direction: 'in',  icon: 'utensils',   tone: TONE.green },
  collection_cancel:  { label: 'Collection Cancelled',    direction: 'out', icon: 'undo',       tone: TONE.amber },
  extra_plate_cancel: { label: 'Extra Plate Cancelled',   direction: 'out', icon: 'undo',       tone: TONE.amber },
  expense:            { label: 'Expense (Cash)',         direction: 'out', icon: 'receipt',    tone: TONE.red },
  expense_refund:     { label: 'Expense Refund',         direction: 'in',  icon: 'undo',       tone: TONE.green },
}

// What the name on a row refers to. The chips said the transaction type but
// never what the name beside them was, so "Carpet Sharma" and "WEDDING" —
// a vendor and an event — read as the same kind of thing.
var SOURCE_META = {
  vendor:     { label: 'Vendor',   icon: 'building', tone: TONE.teal },
  salary:     { label: 'Employee', icon: 'idCard',   tone: TONE.plum },
  collection: { label: 'Event',    icon: 'calendar', tone: TONE.violet },
  expense:    { label: 'Staff',    icon: 'user',     tone: TONE.amber },
}

// The clock time a row was logged at, for the quiet date line under the
// particulars — not a second "Logged ..." sentence of its own.
// The column heading already says pts. Repeating it on every row is the same
// word three hundred and eighty-nine times, in the one column where the
// figures need to line up.
function pts(paise) {
  return formatPoints(paise).replace(' pts', '')
}

function timeOf(ts) {
  if (!ts) return ''
  var d = new Date(ts)
  if (isNaN(d)) return ''
  return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true })
}


// Rolling windows ending today, matching this screen's own default
// (last-30-days) rather than switching to calendar-aligned periods.
var DATE_PRESETS = [
  { k: 'today', label: 'Today' },
  { k: 'yesterday', label: 'Yesterday' },
  { k: 'lastWeek', label: 'Last Week' },
  { k: 'lastMonth', label: 'Last Month' },
  { k: 'lastYear', label: 'Last Year' },
  { k: 'custom', label: 'Custom' },
]
function isoDate(d) { return d.toISOString().split('T')[0] }
function getQuickDateRange(preset) {
  var today = new Date()
  var todayIso = isoDate(today)
  if (preset === 'today') return { from: todayIso, to: todayIso }
  if (preset === 'yesterday') { var y = isoDate(new Date(today.getTime() - 86400000)); return { from: y, to: y } }
  if (preset === 'lastWeek') return { from: isoDate(new Date(today.getTime() - 6 * 86400000)), to: todayIso }
  if (preset === 'lastMonth') return { from: isoDate(new Date(today.getTime() - 29 * 86400000)), to: todayIso }
  if (preset === 'lastYear') return { from: isoDate(new Date(today.getTime() - 364 * 86400000)), to: todayIso }
  return null
}

function DateRangeDropdown({ preset, onChange }) {
  var [open, setOpen] = useState(false)
  // Where to paint the portaled menu — read from the button itself, since it
  // no longer has a positioned ancestor to anchor an absolute child to.
  var [menuPos, setMenuPos] = useState(null)
  var btnRef = useRef(null)
  var menuRef = useRef(null)
  useEffect(function () {
    function onDocClick(e) {
      if (btnRef.current && btnRef.current.contains(e.target)) return
      if (menuRef.current && menuRef.current.contains(e.target)) return
      setOpen(false)
    }
    document.addEventListener('click', onDocClick)
    return function () { document.removeEventListener('click', onDocClick) }
  }, [])
  function toggleOpen() {
    if (!open && btnRef.current) {
      var r = btnRef.current.getBoundingClientRect()
      setMenuPos({ top: r.bottom + 4, left: r.left })
    }
    setOpen(!open)
  }
  var current = DATE_PRESETS.find(function (p) { return p.k === preset }) || DATE_PRESETS[0]
  return (
    <div className="relative shrink-0">
      <button type="button" ref={btnRef} onClick={toggleOpen} aria-pressed={open}
        className="h-9 px-3 inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white text-[12.5px] font-bold text-slate-600 hover:bg-slate-50 hover:text-slate-900 transition-colors">
        <Icon name="calendar" size={14} />
        {current.label}
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={13} />
      </button>
      {/* Portaled rather than an absolute child of this button: the toolbar row
          this sits in needs @3xl:overflow-x-auto so More Filters/Export stay
          reachable at high browser zoom, but overflow-x:auto forces
          overflow-y to clip too — an absolute dropdown here would get cut off
          by that same row instead of floating over the page. */}
      {open && menuPos && createPortal((
        <div ref={menuRef} style={{ position: 'fixed', top: menuPos.top, left: menuPos.left }}
          className="z-50 min-w-[150px] bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden">
          {DATE_PRESETS.map(function (p) {
            var isOn = p.k === preset
            return (
              <button key={p.k} type="button" onClick={function () { onChange(p.k); setOpen(false) }}
                className={'w-full text-left px-3 py-2 text-[12.5px] hover:bg-slate-50 transition-colors ' + (isOn ? 'font-bold text-indigo-700 bg-indigo-50' : 'text-slate-700')}>
                {p.label}
              </button>
            )
          })}
        </div>
      ), document.body)}
    </div>
  )
}

function PaymentsLedger({ profile, onNavigateToExpenses }) {
  var permsNew = (profile && profile.permsNew) || []
  var canView = hasPerm(permsNew, 'finance.payments')
  var isAdmin = hasPerm(permsNew, 'admin.dashboard')
  var canMarkChecked = hasPerm(permsNew, 'finance.wallet.mark_checked')
  var canMarkEntered = hasPerm(permsNew, 'finance.wallet.mark_entered')
  var canExport = hasPerm(permsNew, 'exports.payments')

  // events.venue_name is a plain LMS-synced text field with no venue_id —
  // matching it against this app's own venues master by name is the only way
  // to attach the venue's short code, and only works when the two actually
  // agree on the name.
  var venueCodeByName = {}
  useReferenceData().venues.forEach(function (v) { if (v.name && v.code) venueCodeByName[v.name.toLowerCase()] = v.code })
  function venueLabelWithCode(venueName) {
    if (!venueName) return venueName
    var code = venueCodeByName[venueName.toLowerCase()]
    return code ? code + ' — ' + venueName : venueName
  }

  var [rows, setRows] = useState([])
  var [loading, setLoading] = useState(true)
  var [datePreset, setDatePreset] = useState('lastMonth')
  var [dateFrom, setDateFrom] = useState(function () { return new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0] })
  var [dateTo, setDateTo] = useState(function () { return new Date().toISOString().split('T')[0] })
  function applyDatePreset(k) {
    setDatePreset(k)
    if (k === 'custom') return
    var r = getQuickDateRange(k)
    if (r) { setDateFrom(r.from); setDateTo(r.to) }
  }
  var [modeFilter, setModeFilter] = useState('all') // 'all' | 'cash' | 'bank'
  var [dirFilter, setDirFilter] = useState('all') // 'all' | 'in' | 'out'
  var [search, setSearch] = useState('')
  var [typeFilter, setTypeFilter] = useState('')
  var [enteredFilter, setEnteredFilter] = useState('') // '' | 'yes' | 'no' -- tally_entered_by set or not
  var [checkedFilter, setCheckedFilter] = useState('') // '' | 'yes' | 'no' -- checked_by set or not
  var [showMore, setShowMore] = useState(false)
  var [page, setPage] = useState(1)
  var listRef = useRef(null)
  var [detailTarget, setDetailTarget] = useState(null) // { row, event, collectorName, loading } — vendor/salary/collection rows
  var [enlargedImg, setEnlargedImg] = useState(null)
  useBackButtonClose(!!detailTarget, closeDetail)
  useBackButtonClose(!!enlargedImg, function () { setEnlargedImg(null) })
  var [checkingKey, setCheckingKey] = useState(null)
  var [enteringKey, setEnteringKey] = useState(null)
  var { openExpenseDetail, expenseDetailModal } = useExpenseDetailModal(profile, isAdmin, function () { load() }, onNavigateToExpenses)

  async function load() {
    if (!canView) { setLoading(false); return }
    setLoading(true)

    var [ledgerRes, collectRes, expWalletRes] = await Promise.all([
      fetchAllRows(function () { return supabase
        .from('ledger_entries')
        .select('id, ledger_type, party_id, entry_date, created_at, description, debit_paise, ref_id, ref_type, metadata, created_by, checked_by, checked_at, tally_entered_by, tally_entered_at')
        .in('ledger_type', ['vendor', 'user_salary'])
        .in('ref_type', ['vendor_payment', 'vendor_deduction', 'salary_payment', 'salary_adjustment'])
        // Was a .filter() on the result: every row came over the wire and the
        // ones without a cash or bank mode were dropped here. `->>` on a null
        // metadata is null, and `in` excludes nulls, so the set is unchanged.
        .in('metadata->>mode', ['cash', 'bank'])
        .is('deleted_at', null)
        .gte('entry_date', dateFrom)
        .lte('entry_date', dateTo)
        .order('entry_date', { ascending: false })
        .order('id', { ascending: false }) }),
      // Both legs of a collection, cancelled or not -- plain event collections
      // AND extra-plate collections, which cancel through a different function
      // with its own reversal shape:
      //  - the original row (kept even once status flips to 'cancelled' --
      //    it was still real money in at the time)
      //  - fn_wallet_collect_cancel's reversal (reference_type=
      //    'collection_cancel', reference_id = the original wallet_transaction's
      //    own id)
      //  - fn_extra_plate_cancel's reversal (reference_type=
      //    'extra_plate_cancel', reference_id = the extra_plate_collections
      //    row's id, NOT a wallet_transaction id -- resolved via epcById below).
      //    Confirmed live (pg_get_functiondef) this one DOES set its own
      //    payment_mode on insert, unlike collection_cancel's.
      // Dropping cancelled originals and never fetching either reversal meant
      // a cancelled collection just vanished from this ledger entirely, on
      // both legs -- the opposite of what a cash/bank movement ledger is for.
      fetchAllRows(function () { return supabase
        .from('wallet_transactions')
        .select('id, created_at, amount_paise, description, payment_mode, bank_payment_type, receipt_no, reference_id, reference_type, performed_by, status, received_image_path, checked_by, checked_at, tally_entered_by, tally_entered_at')
        .in('reference_type', ['collection', 'collection_cancel', 'extra_plate_cancel'])
        // fn_wallet_collect_cancel's reversal row never sets payment_mode on
        // itself (see migration 00160's INSERT column list) -- it's backfilled
        // from the original collection's own mode below, once both rows are
        // in hand. Filtering payment_mode up front like every other source in
        // this query would silently drop every reversal before it got there.
        .or('payment_mode.not.is.null,reference_type.eq.collection_cancel')
        .gte('created_at', dateFrom + 'T00:00:00+05:30')
        .lte('created_at', dateTo + 'T23:59:59+05:30')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }) }),
      // Wallet-funded expense spend (payment_cash_paise) — the real cash outflow happens
      // the moment the expense is submitted, funded from the submitter's own wallet float.
      fetchAllRows(function () { return supabase
        .from('wallet_transactions')
        .select('id, wallet_id, amount_paise, description, reference_type, reference_id, created_at')
        .in('reference_type', ['expense', 'expense_refund'])
        .gte('created_at', dateFrom + 'T00:00:00+05:30')
        .lte('created_at', dateTo + 'T23:59:59+05:30')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }) }),
    ])

    var ledgerRows = ledgerRes.data || []
    var collectRows = collectRes.data || []
    var expWalletRows = expWalletRes.data || []

    // Resolve vendor / employee party names
    var vendorIds = []
    var profileIds = []
    ledgerRows.forEach(function (r) {
      var list = r.ledger_type === 'vendor' ? vendorIds : profileIds
      if (list.indexOf(r.party_id) === -1) list.push(r.party_id)
      // Who keyed the row in, which is a different person from whoever it
      // was paid to — the column that used to be blank for every vendor and
      // salary line.
      if (r.created_by && profileIds.indexOf(r.created_by) === -1) profileIds.push(r.created_by)
    })

    // Expense wallet rows only carry a wallet_id — the owning user, and that
    // user's name, come back with the wallet rather than in a wave of their own.
    var walletIdsForOwners = []
    expWalletRows.forEach(function (r) { if (walletIdsForOwners.indexOf(r.wallet_id) === -1) walletIdsForOwners.push(r.wallet_id) })
    var collectIds = collectRows.map(function (w) { return w.id })

    // Every collection's own reference_id, before we know which of them are
    // plate collections. For a plate collection it is the collection's id and
    // not an event's, so a few of these fetch an event nobody reads — the
    // lookup below still takes the event from the plate collection. That is
    // the price of not waiting a whole round trip to find out which is which.
    collectRows.forEach(function (w) {
      if (w.performed_by && profileIds.indexOf(w.performed_by) === -1) profileIds.push(w.performed_by)
    })
    var candidateEventIds = []
    collectRows.forEach(function (w) {
      var n = w.reference_id ? Number(w.reference_id) : null
      if (n && !isNaN(n) && candidateEventIds.indexOf(n) === -1) candidateEventIds.push(n)
    })

    // A cancellation can land weeks after the collection it reverses, so the
    // original can easily fall outside whatever date range is selected even
    // though its 'collection_cancel' row is inside it. Fetched here by id,
    // regardless of date, purely so the reversal row can still show the real
    // cash/bank mode (and get found by the right Cash/Bank quick filter) and
    // its receipt number -- not added as a visible row of its own, since the
    // user's date range deliberately doesn't include it.
    var knownOriginalIds = {}
    collectRows.forEach(function (w) { if (w.reference_type === 'collection') knownOriginalIds[w.id] = true })
    var missingOriginalIds = []
    collectRows.forEach(function (w) {
      if (w.reference_type === 'collection_cancel' && w.reference_id && !knownOriginalIds[w.reference_id] && missingOriginalIds.indexOf(w.reference_id) === -1) {
        missingOriginalIds.push(w.reference_id)
      }
    })

    // An expense-funded row's "checked" state lives on the expense itself
    // (expenses.checked_by/checked_at), same as everywhere else that shows an
    // expense — not on this wallet_transactions row, which has its own
    // checked_by/checked_at used only for plain collections.
    var expenseIdsForCheck = []
    expWalletRows.forEach(function (r) {
      var n = r.reference_id ? Number(r.reference_id) : null
      if (n && !isNaN(n) && expenseIdsForCheck.indexOf(n) === -1) expenseIdsForCheck.push(n)
    })

    // The wallet-owner name used to ride along as an embedded profiles(...)
    // select on this query -- but an embed still goes through profiles' own
    // RLS (only your own row, unless admin/auditor/dept-approver), so it
    // silently came back null for any wallet that wasn't the viewer's own.
    // Owner ids are resolved below instead, through fn_profile_names
    // alongside the checked-by/entered-by names.
    var [vRes, walletOwnersRes, epcRes, pRes, evRes, expCheckRes, missingOriginalsRes] = await Promise.all([
      vendorIds.length > 0 ? supabase.from('vendors').select('id, name').in('id', vendorIds) : Promise.resolve({ data: [] }),
      walletIdsForOwners.length > 0 ? supabase.from('wallets').select('id, user_id').in('id', walletIdsForOwners) : Promise.resolve({ data: [] }),
      // EPC back-links so collections can be split from plain event collections.
      // status included so a cancelled EPC's own originating collection row can
      // be flagged the same way a plain cancelled collection already is -- the
      // original wallet_transactions row's own status never changes when an
      // extra-plate collection is cancelled (confirmed live: fn_extra_plate_cancel
      // only ever updates extra_plate_collections.status), so that flag isn't on
      // the row the rest of this file already knows how to read it from.
      collectIds.length > 0 ? supabase.from('extra_plate_collections').select('id, event_id, wallet_tx_id, status, extras_charged, plates_returned, discount_paise, events(id, event_name, client_name, function_date, venue_name, location, session)').in('wallet_tx_id', collectIds) : Promise.resolve({ data: [] }),
      // fn_profile_names, not a direct select -- RLS on profiles only lets a
      // user read their own row, and most of these are someone else's.
      profileIds.length > 0 ? supabase.rpc('fn_profile_names', { p_ids: profileIds }) : Promise.resolve({ data: [] }),
      candidateEventIds.length > 0 ? supabase.from('events').select('id, event_name, client_name, function_date, venue_name, location, session').in('id', candidateEventIds) : Promise.resolve({ data: [] }),
      expenseIdsForCheck.length > 0 ? supabase.from('expenses').select('id, checked_by, checked_at, tally_entered_by, tally_entered_at').in('id', expenseIdsForCheck) : Promise.resolve({ data: [] }),
      missingOriginalIds.length > 0 ? supabase.from('wallet_transactions').select('id, payment_mode, bank_payment_type, receipt_no').in('id', missingOriginalIds) : Promise.resolve({ data: [] }),
    ])

    var vendorNames = {}; (vRes.data || []).forEach(function (v) { vendorNames[v.id] = v.name })
    var profileNames = {}; (pRes.data || []).forEach(function (p) { profileNames[p.id] = p.name })
    var eventNames = {}; var eventInfo = {}
    ;(evRes.data || []).forEach(function (e) { eventNames[e.id] = e.event_name; eventInfo[e.id] = e })
    var expCheckById = {}; (expCheckRes.data || []).forEach(function (e) { expCheckById[e.id] = e })
    var missingOriginalsById = {}; (missingOriginalsRes.data || []).forEach(function (o) { missingOriginalsById[o.id] = o })

    // Whoever marked an entry checked — collected only after the checked
    // state itself is known (the expense-linked one only just arrived above),
    // so this is its own small follow-up wave rather than folded into the
    // profiles fetch above.
    var checkedByIds = []
    function wantCheckerName(id) { if (id && profileNames[id] == null && checkedByIds.indexOf(id) === -1) checkedByIds.push(id) }
    ledgerRows.forEach(function (r) { wantCheckerName(r.checked_by); wantCheckerName(r.tally_entered_by) })
    collectRows.forEach(function (w) { wantCheckerName(w.checked_by); wantCheckerName(w.tally_entered_by) })
    Object.keys(expCheckById).forEach(function (id) { wantCheckerName(expCheckById[id].checked_by); wantCheckerName(expCheckById[id].tally_entered_by) })
    var walletOwnerMap = {}
    ;(walletOwnersRes.data || []).forEach(function (w) {
      walletOwnerMap[w.id] = w.user_id
      wantCheckerName(w.user_id)
    })
    if (checkedByIds.length > 0) {
      // fn_profile_names, not a direct select -- same RLS gap as above.
      var checkerRes = await supabase.rpc('fn_profile_names', { p_ids: checkedByIds })
      ;(checkerRes.data || []).forEach(function (p) { profileNames[p.id] = p.name })
    }

    var epcByWalletTx = {}
    var epcById = {}
    ;(epcRes.data || []).forEach(function (e) {
      if (e.wallet_tx_id) epcByWalletTx[e.wallet_tx_id] = e
      epcById[e.id] = e
      if (e.events && e.events.id && eventInfo[e.events.id] == null) eventInfo[e.events.id] = e.events
      if (e.events && e.events.id && eventNames[e.events.id] == null) eventNames[e.events.id] = e.events.event_name
    })

    // Same out-of-range problem as missingOriginalIds above, one level
    // removed: the main extra_plate_collections query above only looked
    // among IN-RANGE wallet_tx_ids, so an 'extra_plate_cancel' reversal whose
    // own collection predates the range has no epcById entry at all yet --
    // confirmed the common case (a cancel can land weeks after the plates
    // were actually collected), not a rare one.
    var missingEpcIds = []
    collectRows.forEach(function (w) {
      if (w.reference_type === 'extra_plate_cancel' && w.reference_id && !epcById[w.reference_id] && missingEpcIds.indexOf(w.reference_id) === -1) {
        missingEpcIds.push(w.reference_id)
      }
    })
    if (missingEpcIds.length > 0) {
      var moreEpcRes = await supabase.from('extra_plate_collections')
        .select('id, event_id, wallet_tx_id, status, extras_charged, plates_returned, discount_paise, events(id, event_name, client_name, function_date, venue_name, location, session)')
        .in('id', missingEpcIds)
      ;(moreEpcRes.data || []).forEach(function (e) {
        if (e.wallet_tx_id) epcByWalletTx[e.wallet_tx_id] = e
        epcById[e.id] = e
        if (e.events && e.events.id && eventInfo[e.events.id] == null) eventInfo[e.events.id] = e.events
        if (e.events && e.events.id && eventNames[e.events.id] == null) eventNames[e.events.id] = e.events.event_name
      })
    }

    // So a 'collection_cancel' reversal row (which carries no event link and
    // no payment_mode of its own -- see the query above) can borrow both
    // from the original collection it reverses.
    var collectionById = {}
    collectRows.forEach(function (w) { if (w.reference_type === 'collection') collectionById[w.id] = w })
    // Fill in whatever the date range itself left out (see missingOriginalIds
    // above) -- these only ever supply mode/receipt/bank-payment-type to a
    // reversal row below, they were never added to collectRows itself.
    Object.keys(missingOriginalsById).forEach(function (id) { if (!collectionById[id]) collectionById[id] = missingOriginalsById[id] })
    // Same again for an extra-plate cancel's own original, now that
    // missingEpcIds may have surfaced more wallet_tx_ids to chase.
    var stillMissingOriginalIds = []
    Object.keys(epcById).forEach(function (id) {
      var e = epcById[id]
      if (e.wallet_tx_id && !collectionById[e.wallet_tx_id] && stillMissingOriginalIds.indexOf(e.wallet_tx_id) === -1) {
        stillMissingOriginalIds.push(e.wallet_tx_id)
      }
    })
    if (stillMissingOriginalIds.length > 0) {
      var moreOriginalsRes = await supabase.from('wallet_transactions')
        .select('id, payment_mode, bank_payment_type, receipt_no')
        .in('id', stillMissingOriginalIds)
      ;(moreOriginalsRes.data || []).forEach(function (o) { if (!collectionById[o.id]) collectionById[o.id] = o })
    }

    var combined = []
    ledgerRows.forEach(function (r) {
      var meta = TYPE_META[r.ref_type] || { label: r.ref_type, direction: 'out', tone: CHIP_NEUTRAL, icon: null }
      var partyName = r.ledger_type === 'vendor' ? (vendorNames[r.party_id] || '—') : (profileNames[r.party_id] || '—')
      combined.push({
        key: 'le:' + r.id,
        source: r.ledger_type === 'vendor' ? 'vendor' : 'salary',
        date: r.entry_date,
        logged_at: r.created_at,
        direction: meta.direction,
        mode: r.metadata.mode,
        amount_paise: r.debit_paise || 0,
        party_name: partyName,
        description: r.description || '',
        type_label: meta.label,
        type_tone: meta.tone || CHIP_NEUTRAL,
        type_icon: meta.icon || null,
        recorded_by: (r.created_by && profileNames[r.created_by]) || '',
        _metadata: r.metadata,
        checked_by: r.checked_by,
        checked_at: r.checked_at,
        _checkedByName: (r.checked_by && profileNames[r.checked_by]) || null,
        tally_entered_by: r.tally_entered_by,
        tally_entered_at: r.tally_entered_at,
        _enteredByName: (r.tally_entered_by && profileNames[r.tally_entered_by]) || null,
        _checkId: r.id,
      })
    })
    collectRows.forEach(function (w) {
      var isPlainCancelLeg = w.reference_type === 'collection_cancel'
      var isEpcCancelLeg = w.reference_type === 'extra_plate_cancel'
      var isCancelLeg = isPlainCancelLeg || isEpcCancelLeg
      // The two reversal shapes point at different things by reference_id:
      // collection_cancel -> the original wallet_transaction's own id;
      // extra_plate_cancel -> the extra_plate_collections row's own id (never
      // a wallet_transaction id at all). Resolved here so either cancellation
      // shows the same event/party/mode a reader would expect from its receipt.
      var original = isPlainCancelLeg ? collectionById[w.reference_id] : null
      var epcFromCancel = isEpcCancelLeg ? epcById[w.reference_id] : null
      if (isEpcCancelLeg && epcFromCancel && epcFromCancel.wallet_tx_id) original = collectionById[epcFromCancel.wallet_tx_id]
      // Whichever row actually carries the real reference (the original, be
      // it looked up directly or for either cancel leg) -- source of both the
      // EPC lookup and the plain event-id fallback below.
      var sourceRow = isCancelLeg ? original : w
      var epc = epcFromCancel || (sourceRow ? epcByWalletTx[sourceRow.id] : null)
      var isEpc = !!epc
      var meta = isPlainCancelLeg ? TYPE_META.collection_cancel
        : isEpcCancelLeg ? TYPE_META.extra_plate_cancel
        : (isEpc ? TYPE_META.epc : TYPE_META.collection)
      var evId = isEpc ? epc.event_id : ((sourceRow && sourceRow.reference_id) ? Number(sourceRow.reference_id) : null)
      var partyName = (evId && eventNames[evId]) || '—'
      var clientName = (evId && eventInfo[evId] && eventInfo[evId].client_name) || ''
      combined.push({
        key: 'wt:' + w.id,
        source: 'collection',
        date: w.created_at ? w.created_at.split('T')[0] : '',
        logged_at: w.created_at,
        direction: meta.direction,
        // The reversal never carries its own mode (see the query comment
        // above) -- it moved the same cash/bank the original did. Original
        // checked first: it's the one that's actually ever set.
        mode: (original && original.payment_mode) || w.payment_mode || null,
        _bankPaymentType: (original && original.bank_payment_type) || w.bank_payment_type || null,
        amount_paise: w.amount_paise || 0,
        party_name: partyName,
        collector_name: (w.performed_by && profileNames[w.performed_by]) || '',
        recorded_by: (w.performed_by && profileNames[w.performed_by]) || '',
        description: w.description || (w.receipt_no ? '#' + w.receipt_no : ''),
        type_label: meta.label,
        type_tone: meta.tone || CHIP_NEUTRAL,
        type_icon: meta.icon || null,
        _eventId: evId,
        _isEpc: isEpc,
        _epc: epc || null,
        _eventInfo: (evId && eventInfo[evId]) || null,
        _clientName: clientName,
        _receiptNo: w.receipt_no || (original && original.receipt_no) || null,
        _performedBy: w.performed_by,
        _imgUrl: getReceiptUrl(w.received_image_path),
        _imgIsVoice: isVoiceNotePath(w.received_image_path),
        // True only for the original leg once it's been cancelled -- the
        // reversal row itself is never flagged this way, it IS the cancel.
        // Two different signals depending on which path cancelled it: a plain
        // collection flips its own wallet_transactions.status; an extra-plate
        // collection instead flips extra_plate_collections.status and never
        // touches the funding wallet_transactions row at all (confirmed live).
        _cancelled: !isCancelLeg && (w.status === 'cancelled' || (isEpc && epc.status === 'cancelled')),
        checked_by: w.checked_by,
        checked_at: w.checked_at,
        _checkedByName: (w.checked_by && profileNames[w.checked_by]) || null,
        tally_entered_by: w.tally_entered_by,
        tally_entered_at: w.tally_entered_at,
        _enteredByName: (w.tally_entered_by && profileNames[w.tally_entered_by]) || null,
        _checkId: w.id,
      })
    })
    expWalletRows.forEach(function (r) {
      var meta = TYPE_META[r.reference_type]
      var uid = walletOwnerMap[r.wallet_id]
      var partyName = (uid && profileNames[uid]) || '—'
      var expId = r.reference_id ? Number(r.reference_id) : null
      var expChecked = expId && expCheckById[expId] ? expCheckById[expId] : null
      combined.push({
        key: 'we:' + r.id,
        source: 'expense',
        // The wallet this came out of belongs to whoever spent it, so the
        // party and the recorder are the same person here.
        recorded_by: partyName === '—' ? '' : partyName,
        date: r.created_at ? r.created_at.split('T')[0] : '',
        logged_at: r.created_at,
        direction: meta.direction,
        mode: 'cash',
        amount_paise: r.amount_paise || 0,
        party_name: partyName,
        description: r.description || '',
        type_label: meta.label,
        type_tone: meta.tone || CHIP_NEUTRAL,
        type_icon: meta.icon || null,
        _expenseId: r.reference_id,
        checked_by: expChecked ? expChecked.checked_by : null,
        checked_at: expChecked ? expChecked.checked_at : null,
        _checkedByName: (expChecked && expChecked.checked_by && profileNames[expChecked.checked_by]) || null,
        tally_entered_by: expChecked ? expChecked.tally_entered_by : null,
        tally_entered_at: expChecked ? expChecked.tally_entered_at : null,
        _enteredByName: (expChecked && expChecked.tally_entered_by && profileNames[expChecked.tally_entered_by]) || null,
        _checkId: expId,
      })
    })

    combined.sort(function (a, b) { return (b.logged_at || '').localeCompare(a.logged_at || '') })
    setRows(combined)
    setLoading(false)
  }

  // Same three RPCs VendorLedger.jsx already uses — a vendor/salary row
  // checks its own ledger_entries row, a collection checks its own
  // wallet_transactions row, and an expense-funded row checks the expense
  // itself (not this wallet_transactions row), since that's the one row an
  // expense can show up as "checked" on everywhere else in the app.
  // Patches just the one row in place rather than re-running load() (every
  // table + join it does, for all ~177 rows) after an action that only
  // ever changes one row's own checked/entered stamp. load() used to run
  // unconditionally here on top of whatever load() the useRealtime
  // subscription below already triggers from this same write landing in
  // the DB — the visible "whole list reloads" on every single click.
  function patchRow(key, patch) {
    setRows(function (prev) { return prev.map(function (r) { return r.key === key ? Object.assign({}, r, patch) : r }) })
  }

  async function toggleChecked(row) {
    if (checkingKey || !row._checkId) return
    setCheckingKey(row.key)
    var rpcName = row.source === 'collection' ? 'fn_toggle_wallet_check'
      : row.source === 'expense' ? 'fn_toggle_expense_check'
      : 'fn_toggle_ledger_check'
    var paramName = row.source === 'collection' ? 'p_transaction_id'
      : row.source === 'expense' ? 'p_expense_id'
      : 'p_entry_id'
    var params = {}; params[paramName] = row._checkId
    var { data, error } = await supabase.rpc(rpcName, params)
    setCheckingKey(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowChecked = !!data
    patchRow(row.key, {
      checked_by: nowChecked ? profile.id : null,
      checked_at: nowChecked ? new Date().toISOString() : null,
      _checkedByName: nowChecked ? profile.name : null,
    })
  }

  async function toggleEntered(row) {
    if (enteringKey || !row._checkId) return
    setEnteringKey(row.key)
    var rpcName = row.source === 'collection' ? 'fn_toggle_wallet_tally_entered'
      : row.source === 'expense' ? 'fn_toggle_expense_tally_entered'
      : 'fn_toggle_ledger_tally_entered'
    var paramName = row.source === 'collection' ? 'p_transaction_id'
      : row.source === 'expense' ? 'p_expense_id'
      : 'p_entry_id'
    var params = {}; params[paramName] = row._checkId
    var { data, error } = await supabase.rpc(rpcName, params)
    setEnteringKey(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowEntered = !!data
    patchRow(row.key, {
      tally_entered_by: nowEntered ? profile.id : null,
      tally_entered_at: nowEntered ? new Date().toISOString() : null,
      _enteredByName: nowEntered ? profile.name : null,
    })
  }

  useEffect(function () { load() }, [canView, dateFrom, dateTo])
  useRealtime(['ledger_entries', 'wallet_transactions', 'extra_plate_collections', 'wallets'], function () { load() })

  function openRow(r) {
    if (r.source === 'expense') { openExpenseDetail(Number(r._expenseId)); return }
    setDetailTarget({ row: r, event: null, collectorName: '', loading: r.source === 'collection' })
    if (r.source === 'collection' && (r._eventId || r._performedBy)) {
      Promise.all([
        r._eventId
          ? supabase.from('events').select('id, contract_no, event_name, client_name, function_date, venue_name, location, created_user_name').eq('id', r._eventId).maybeSingle()
          : Promise.resolve({ data: null }),
        // fn_profile_names, not a direct select -- RLS on profiles only lets
        // a user read their own row, and the collector is usually not the
        // viewer.
        r._performedBy
          ? supabase.rpc('fn_profile_names', { p_ids: [r._performedBy] })
          : Promise.resolve({ data: null }),
      ]).then(function (res) {
        var collectorRow = res[1].data ? res[1].data[0] : null
        setDetailTarget({ row: r, event: res[0].data || null, collectorName: (collectorRow && collectorRow.name) || '', loading: false })
      })
    }
  }

  function closeDetail() { setDetailTarget(null) }

  var visible = useMemo(function () {
    var q = search.trim().toLowerCase()
    var out = rows.filter(function (r) {
      if (modeFilter !== 'all' && r.mode !== modeFilter) return false
      if (dirFilter !== 'all' && r.direction !== dirFilter) return false
      if (typeFilter && r.type_label !== typeFilter) return false
      if (enteredFilter === 'yes' && !r.tally_entered_by) return false
      if (enteredFilter === 'no' && r.tally_entered_by) return false
      if (checkedFilter === 'yes' && !r.checked_by) return false
      if (checkedFilter === 'no' && r.checked_by) return false
      if (q) {
        // The collector and the type are on the row, so they are worth
        // searching: "who took this" is a question people actually ask of
        // this screen, and it used to match nothing.
        // _receiptNo included so searching the last few digits printed on a
        // receipt (the part someone actually remembers) finds it -- it wasn't
        // in the haystack at all before, only ever visible, never searchable.
        // _clientName (the guest, e.g. "Mr. Pankaj Prasad") is separate from
        // party_name on a collection row, which is actually the event/function
        // name ("SANGEET") -- without it, searching the guest's own name found
        // nothing.
        var hay = [r.party_name, r._clientName, r.description, r.collector_name, r.recorded_by, r.type_label, r._receiptNo].join(' ').toLowerCase()
        if (hay.indexOf(q) === -1 && !matchesAmountQuery(q, r.amount_paise)) return false
      }
      return true
    })
    // Newest first, always. A ledger is read from the last thing that
    // happened backwards, and the four orders behind the dropdown were three
    // nobody chose and the one it already had.
    out.sort(function (a, b) { return (b.logged_at || '').localeCompare(a.logged_at || '') })
    return out
  }, [rows, modeFilter, dirFilter, typeFilter, enteredFilter, checkedFilter, search])

  // Every type present in the range, so the filter cannot offer one that
  // returns nothing — and how many rows are behind each, so pressing one is a
  // decision rather than a guess. Commonest first: the long tail of types this
  // business barely uses should not sit above the two it lives on.
  var typesPresent = useMemo(function () {
    var byLabel = {}
    rows.forEach(function (r) {
      if (!r.type_label) return
      byLabel[r.type_label] = (byLabel[r.type_label] || 0) + 1
    })
    return Object.keys(byLabel)
      .map(function (k) { return { label: k, count: byLabel[k] } })
      .sort(function (a, b) { return b.count - a.count || a.label.localeCompare(b.label) })
  }, [rows])

  // Counts for the Entered/Checked filter buttons, same reasoning as
  // typesPresent above -- shown against "Yes"/"No" so pressing one is a
  // decision rather than a guess.
  var enteredCounts = useMemo(function () {
    var yes = 0
    rows.forEach(function (r) { if (r.tally_entered_by) yes++ })
    return { yes: yes, no: rows.length - yes }
  }, [rows])
  var checkedCounts = useMemo(function () {
    var yes = 0
    rows.forEach(function (r) { if (r.checked_by) yes++ })
    return { yes: yes, no: rows.length - yes }
  }, [rows])

  // Any narrowing makes the page you were on meaningless.
  useEffect(function () { setPage(1) }, [modeFilter, dirFilter, typeFilter, enteredFilter, checkedFilter, search, dateFrom, dateTo])

  function exportCsv() {
    function esc(v) {
      var t = String(v == null ? '' : v)
      if (t.indexOf(',') !== -1 || t.indexOf('"') !== -1 || t.indexOf('\n') !== -1) return '"' + t.replace(/"/g, '""') + '"'
      return t
    }
    var head = ['Date', 'Logged', 'Type', 'Party', 'Party kind', 'Mode', 'Direction', 'Points', 'Recorded by', 'Description']
    // Points as a number: a spreadsheet cannot add up "80,000 pts".
    var body = visible.map(function (r) {
      return [
        formatDate(r.date), formatDateTime(r.logged_at), r.type_label, r.party_name,
        (SOURCE_META[r.source] || {}).label || r.source, r.mode, r.direction === 'in' ? 'In' : 'Out',
        (r.direction === 'in' ? 1 : -1) * ((r.amount_paise || 0) / 100),
        r.recorded_by || r.collector_name || '', r.description || '',
      ].map(esc).join(',')
    })
    var csv = head.join(',') + '\n' + body.join('\n') + '\n'
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    var url = URL.createObjectURL(blob)
    var a = document.createElement('a')
    a.href = url
    a.download = 'cash-bank-' + dateFrom + '-to-' + dateTo + '.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  // Paging takes you to the top of the new page. Pressing Next at the foot of
  // twenty-five rows otherwise leaves you at the foot of the next twenty-five,
  // reading upwards from the end of something you never saw the start of.
  function goPage(n) {
    setPage(n)
    scrollToTopOf(listRef.current)
  }

  var PAGE_SIZE = 25
  var pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE))
  var pageNow = Math.min(page, pageCount)
  var pageRows = visible.slice((pageNow - 1) * PAGE_SIZE, pageNow * PAGE_SIZE)
  var firstShown = visible.length === 0 ? 0 : (pageNow - 1) * PAGE_SIZE + 1
  var lastShown = Math.min(pageNow * PAGE_SIZE, visible.length)

  // 1 … 4 5 6 … 65, never sixty-five buttons.
  var pageButtons = []
  for (var pi = 1; pi <= pageCount; pi++) {
    if (pi === 1 || pi === pageCount || (pi >= pageNow - 1 && pi <= pageNow + 1)) pageButtons.push(pi)
    else if (pageButtons[pageButtons.length - 1] !== '…') pageButtons.push('…')
  }

  var quickActive = modeFilter === 'all' && dirFilter === 'all' && !typeFilter && !enteredFilter && !checkedFilter
  // Anything narrowing the list beyond the default view — a quick filter, a
  // type, a search, or a date range other than Last Month.
  var anyFilterOn = !quickActive || !!search || datePreset !== 'lastMonth'
  // Back to the default: All, no type, no search, Last Month.
  function resetAllFilters() {
    setModeFilter('all'); setDirFilter('all'); setTypeFilter(''); setEnteredFilter(''); setCheckedFilter(''); setSearch('')
    if (datePreset !== 'lastMonth') applyDatePreset('lastMonth')
  }


  var totals = useMemo(function () {
    var totalIn = 0, totalOut = 0
    visible.forEach(function (r) {
      if (r.direction === 'in') totalIn += r.amount_paise
      else totalOut += r.amount_paise
    })
    return { in: totalIn, out: totalOut, net: totalIn - totalOut }
  }, [visible])

  if (!canView) {
    return <p className="text-gray-400 text-sm text-center py-8">No access</p>
  }

  // Five pills in one row read as five of the same thing, one of which you
  // pick. They are three things: a reset, a pair asking where the money sat,
  // and a pair asking which way it moved — and the two pairs are independent,
  // so Cash and Income can be on together. Grouped behind rules, the row says
  // that without a sentence explaining it.
  var QUICK_GROUPS = [
    [{ k: 'all',  label: 'All',     on: quickActive,           run: function () { setModeFilter('all'); setDirFilter('all'); setTypeFilter('') }, tone: 'indigo' }],
    [{ k: 'cash', label: 'Cash',    on: modeFilter === 'cash', run: function () { setModeFilter(modeFilter === 'cash' ? 'all' : 'cash') }, tone: 'green' },
     { k: 'bank', label: 'Bank',    on: modeFilter === 'bank', run: function () { setModeFilter(modeFilter === 'bank' ? 'all' : 'bank') }, tone: 'blue' }],
    [{ k: 'in',   label: 'Income',  on: dirFilter === 'in',    run: function () { setDirFilter(dirFilter === 'in' ? 'all' : 'in') }, tone: 'emerald' },
     { k: 'out',  label: 'Expense', on: dirFilter === 'out',   run: function () { setDirFilter(dirFilter === 'out' ? 'all' : 'out') }, tone: 'rose' }],
  ]
  // Pressed colours the writing and the outline around it — a hairline and a
  // word, not a filled shape. A fill put a block of colour into a toolbar of
  // white controls, loud out of proportion to a filter being on; an outline is
  // the same statement at the weight the thing deserves. Resting, every pill
  // is grey: five colours sitting there unpressed would each be claiming
  // something is already in force.
  var QUICK_TONE = {
    indigo:  'border-indigo-400 text-indigo-600',
    green:   'border-[#86EFAC] text-[#16A34A]',
    blue:    'border-[#93C5FD] text-[#2563EB]',
    emerald: 'border-emerald-400 text-emerald-600',
    rose:    'border-rose-400 text-rose-600',
  }

  return (
    <div className="@container space-y-3">
      <div className={CARD + ' px-4 py-3 overflow-hidden'}>
        {/* One row on anything wide enough to hold it. It still wraps on a
            phone, where three controls side by side would each be too narrow
            to use.

            @3xl is a rough "is there room" guess, not a guarantee — the
            Quick Filters group's width varies with how many buttons are
            configured, and browser zoom shrinks the effective CSS-pixel
            width of the container without changing which container-query
            breakpoint matches. When the guess is wrong, every group here is
            shrink-0 and the card clips overflow, so More Filters and Export
            were silently pushed past the edge with no way to reach them.
            overflow-x-auto turns that into a scroll instead of a dead end. */}
        <div className="flex flex-wrap @3xl:flex-nowrap @3xl:overflow-x-auto @3xl:ambria-thin-scroll items-center gap-x-4 gap-y-3">
          <div className="w-full @3xl:w-auto flex flex-wrap items-center gap-2 @3xl:shrink-0">
            <DateRangeDropdown preset={datePreset} onChange={applyDatePreset} />
            {/* Only Custom needs the actual pickers — every other preset
                already carries its own dates, and showing two more controls
                for them was what pushed More Filters/Export off the row in
                the first place.
                The app's own picker: <input type="date"> renders mm/dd/yyyy
                in US order whatever the locale, which next to "08 Dec 2025"
                everywhere else on the screen is the one that looks wrong. */}
            {datePreset === 'custom' && (
              <>
                <div className="w-[136px]">
                  <EventDatePicker value={dateFrom} onChange={function (v) { if (v) setDateFrom(v) }}
                    collapsible includePast plain neutral placeholder="From" />
                </div>
                <Icon name="arrowRight" size={14} className="shrink-0 text-slate-400" />
                <div className="w-[136px]">
                  <EventDatePicker value={dateTo} onChange={function (v) { if (v) setDateTo(v) }}
                    collapsible includePast plain neutral placeholder="To" />
                </div>
              </>
            )}
            {/* Phone: Reset sits here, on the date's row where it is always
                in sight — at the end of the pills it scrolled out of view. */}
            {anyFilterOn && (
              <button type="button" onClick={resetAllFilters} title="Clear every filter and show all"
                className="@3xl:hidden ml-auto h-9 px-3.5 inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 text-[12.5px] font-bold text-rose-600 active:bg-rose-100 transition-colors">
                <Icon name="refresh" size={13} />Reset
              </button>
            )}
          </div>

          {/* Phone: each pill starts from its own label's width and they all
              grow or shrink together (flex-auto), so a long word like Expense
              gets the room it needs while All stays small — equal columns cut
              Expense short, natural widths alone ran off narrow phones. */}
          <div className="@3xl:hidden w-full flex items-center gap-1">
            {QUICK_GROUPS.map(function (group, gi) {
              return [
                // A rule after All and after Bank: the reset, where the money
                // sat, which way it moved — three groups, told apart.
                gi > 0 ? <span key={'sep' + gi} aria-hidden="true" className="shrink-0 w-px h-5 mx-0.5 bg-slate-300" /> : null,
              ].concat(group.map(function (q) {
                return (
                  <button key={q.k} type="button" onClick={q.run} aria-pressed={q.on}
                    className={'flex-auto min-w-0 h-8 px-1.5 rounded-full border bg-white text-[11.5px] font-bold whitespace-nowrap overflow-hidden text-ellipsis transition-colors ' +
                      (q.on ? QUICK_TONE[q.tone] : 'border-slate-300 text-slate-600')}>
                    {q.label}
                  </button>
                )
              }))
            })}
          </div>
          {/* Wide: one row of pills grouped behind rules. */}
          <div className="hidden @3xl:flex w-auto items-center gap-2 shrink-0">
            <div className="w-full @3xl:w-auto flex flex-nowrap items-center justify-between @3xl:justify-start gap-1.5 @3xl:gap-2.5">
              {QUICK_GROUPS.map(function (group, gi) {
                return (
                  <div key={gi} className="flex items-center gap-1.5 @3xl:gap-2.5">
                    {gi > 0 && <span aria-hidden="true" className="w-px h-5 bg-slate-200" />}
                    <div className="flex items-center gap-1 @3xl:gap-1.5">
                      {group.map(function (q) {
                        return (
                          <button key={q.k} type="button" onClick={q.run} aria-pressed={q.on}
                            className={'shrink-0 h-8 px-2.5 @3xl:px-3 rounded-full border bg-white text-[12px] font-bold whitespace-nowrap transition-colors hover:bg-slate-50 ' +
                              (q.on ? QUICK_TONE[q.tone] : 'border-slate-300 text-slate-600 hover:text-slate-900')}>
                            {q.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
              {/* Reset: everything back to All in one press — the quick
                  filters, the type, the search and the date range. Shown
                  only while something is narrowing the list. */}
              {anyFilterOn && (
                <div className="hidden @3xl:flex items-center gap-2.5">
                  <span aria-hidden="true" className="w-px h-5 bg-slate-200" />
                  <button type="button" onClick={resetAllFilters} title="Clear every filter and show all"
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 text-[12px] font-bold text-rose-600 hover:bg-rose-100 transition-colors">
                    <Icon name="refresh" size={13} />Reset
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="w-full @3xl:w-auto flex items-center gap-2 @3xl:ml-auto @3xl:shrink-0">
            {/* Search is the control people reach for most on this screen, so
                it does not live one press deep behind More Filters. On a phone
                it takes what the row has left. */}
            <SearchField value={search} onChange={function (v) { setSearch(v) }}
              placeholder="Search transactions or amount..." className="flex-1 min-w-0 @3xl:flex-none @3xl:w-[220px]" />
            <button type="button" onClick={function () { setShowMore(!showMore) }} aria-pressed={showMore}
              className={'shrink-0 h-10 @3xl:h-9 px-3 inline-flex items-center gap-1.5 rounded-xl border text-[12.5px] font-bold transition-colors ' +
                (showMore || typeFilter || enteredFilter || checkedFilter
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                  : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900')}>
              <Icon name="filter" size={14} />
              <span className="hidden @md:inline">More Filters</span>
              <span className="@md:hidden">Filters</span>
              <Icon name={showMore ? 'chevronUp' : 'chevronDown'} size={13} />
            </button>
            {canExport && (
              <button type="button" onClick={exportCsv} disabled={visible.length === 0}
                title="Export everything the filters have left, in the order it is shown"
                aria-label="Export"
                className="shrink-0 h-10 w-10 @md:w-auto @3xl:h-9 justify-center @md:px-3.5 inline-flex items-center gap-1.5 rounded-xl text-[12.5px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-[0.98] disabled:opacity-40 disabled:hover:bg-indigo-600 transition-all">
                <Icon name="download" size={14} />
                <span className="hidden @md:inline">Export</span>
              </button>
            )}
          </div>
        </div>

        {showMore && (
          /* A drawer on its own ground under the toolbar. Search left it for
             the row above, so what is behind the button is the one thing that
             needs the room: every type in the range, with its count. */
          <div className="mt-3 -mx-4 -mb-3 px-4 py-3.5 border-t border-slate-200 bg-slate-50/70">
            <div className="flex items-center justify-between gap-3 mb-1.5">
              <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">Transaction type</p>
              {typeFilter && (
                <button type="button" onClick={function () { setTypeFilter('') }}
                  className="text-[11.5px] font-bold text-rose-600 hover:text-rose-700 transition-colors">
                  Clear
                </button>
              )}
            </div>
            {/* Phone: an even two-column grid, each type's name at the left and
                its count at the right; the free-flowing row when wide. */}
            <div className="grid grid-cols-2 gap-1.5 @2xl:flex @2xl:flex-wrap">
              <button type="button" onClick={function () { setTypeFilter('') }} aria-pressed={typeFilter === ''}
                className={'h-9 @2xl:h-8 px-3 rounded-lg border text-[12px] font-bold text-left @2xl:text-center transition-colors ' +
                  (typeFilter === '' ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50')}>
                Any
              </button>
              {typesPresent.map(function (t) {
                var on = typeFilter === t.label
                return (
                  <button key={t.label} type="button" aria-pressed={on}
                    onClick={function () { setTypeFilter(on ? '' : t.label) }}
                    className={'min-w-0 h-9 @2xl:h-8 pl-3 pr-2 inline-flex items-center justify-between @2xl:justify-start gap-2 rounded-lg border text-[12px] font-bold transition-colors ' +
                      (on ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50')}>
                    <span className="truncate">{t.label}</span>
                    <span data-notranslate className={'shrink-0 px-1.5 rounded-md text-[11px] tabular-nums ' +
                      (on ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500')}>{t.count}</span>
                  </button>
                )
              })}
            </div>

            {/* Entered/Checked are two independent tally markers (see
                MARK ENTERED/MARK CHECKED on each row) -- Any/Yes/No each,
                same button style as Transaction type above but with no
                count-per-value needed beyond the two outcomes. */}
            <div className="flex items-center justify-between gap-3 mt-3.5 mb-1.5">
              <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">Entered</p>
              {enteredFilter && (
                <button type="button" onClick={function () { setEnteredFilter('') }}
                  className="text-[11.5px] font-bold text-rose-600 hover:text-rose-700 transition-colors">
                  Clear
                </button>
              )}
            </div>
            <div className="grid grid-cols-3 gap-1.5 @2xl:flex @2xl:flex-wrap">
              {[{ v: '', label: 'Any', count: rows.length }, { v: 'yes', label: 'Entered', count: enteredCounts.yes }, { v: 'no', label: 'Not Entered', count: enteredCounts.no }].map(function (opt) {
                var on = enteredFilter === opt.v
                return (
                  <button key={opt.v || 'any'} type="button" aria-pressed={on}
                    onClick={function () { setEnteredFilter(opt.v) }}
                    className={'min-w-0 h-9 @2xl:h-8 pl-3 pr-2 inline-flex items-center justify-between @2xl:justify-start gap-2 rounded-lg border text-[12px] font-bold transition-colors ' +
                      (on ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50')}>
                    <span className="truncate">{opt.label}</span>
                    <span data-notranslate className={'shrink-0 px-1.5 rounded-md text-[11px] tabular-nums ' +
                      (on ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500')}>{opt.count}</span>
                  </button>
                )
              })}
            </div>

            <div className="flex items-center justify-between gap-3 mt-3.5 mb-1.5">
              <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">Checked</p>
              {checkedFilter && (
                <button type="button" onClick={function () { setCheckedFilter('') }}
                  className="text-[11.5px] font-bold text-rose-600 hover:text-rose-700 transition-colors">
                  Clear
                </button>
              )}
            </div>
            <div className="grid grid-cols-3 gap-1.5 @2xl:flex @2xl:flex-wrap">
              {[{ v: '', label: 'Any', count: rows.length }, { v: 'yes', label: 'Checked', count: checkedCounts.yes }, { v: 'no', label: 'Not Checked', count: checkedCounts.no }].map(function (opt) {
                var on = checkedFilter === opt.v
                return (
                  <button key={opt.v || 'any'} type="button" aria-pressed={on}
                    onClick={function () { setCheckedFilter(opt.v) }}
                    className={'min-w-0 h-9 @2xl:h-8 pl-3 pr-2 inline-flex items-center justify-between @2xl:justify-start gap-2 rounded-lg border text-[12px] font-bold transition-colors ' +
                      (on ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50')}>
                    <span className="truncate">{opt.label}</span>
                    <span data-notranslate className={'shrink-0 px-1.5 rounded-md text-[11px] tabular-nums ' +
                      (on ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500')}>{opt.count}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>

      <div ref={listRef} className={CARD + ' overflow-hidden scroll-mt-4'}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-100">
          <div className="min-w-0">
            <p className="font-display text-[15px] font-bold text-slate-900">
              Showing <span data-notranslate className="tabular-nums">{visible.length}</span> transaction{visible.length === 1 ? '' : 's'}
            </p>
            <p className="text-[12px] font-semibold text-slate-400" data-notranslate>
              from {formatDate(dateFrom)} to {formatDate(dateTo)}
            </p>
          </div>
          <div className="w-full @2xl:w-auto flex flex-wrap items-center gap-2">
            {/* What the range came to, which is the reason anyone opens a
                ledger over a date range in the first place. Three loose grey
                chips read as three unrelated numbers; in and out are the two
                halves of one sum and net is what they come to, so they are one
                object divided by rules, each half tinted the way its column of
                amounts already is. */}
            {/* Phone: In and Out side by side, Net across the full width under
                them — room for each figure and its unit on one line. */}
            <div className="@2xl:hidden w-full grid grid-cols-2 gap-2">
              {[{ l: 'In', v: totals.in, icon: 'download', box: 'bg-emerald-50 border-emerald-100', ic: 'bg-emerald-100 text-emerald-600', lc: 'text-emerald-700', c: 'text-emerald-700' },
                { l: 'Out', v: totals.out, icon: 'arrowRight', rot: '-rotate-90', box: 'bg-rose-50 border-rose-100', ic: 'bg-rose-100 text-rose-600', lc: 'text-rose-700', c: 'text-rose-700' }].map(function (t) {
                return (
                  <div key={t.l} className={'min-w-0 rounded-xl border px-3 py-2.5 ' + t.box}>
                    <div className="flex items-center gap-1.5">
                      <span className={'shrink-0 w-6 h-6 rounded-full inline-flex items-center justify-center ' + t.ic}>
                        <Icon name={t.icon} size={12} className={t.rot || ''} />
                      </span>
                      <span className={'text-[11px] font-bold uppercase tracking-[0.08em] ' + t.lc}>{t.l}</span>
                    </div>
                    <p data-notranslate className={'mt-1.5 text-[15px] font-extrabold tabular-nums leading-tight ' + t.c}>
                      {formatPointsPlain(t.v)} <span className="text-[11px] font-semibold opacity-80">pts</span>
                    </p>
                  </div>
                )
              })}
              <div className="col-span-2 flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5">
                <span className="flex items-center gap-1.5">
                  <span className="shrink-0 w-6 h-6 rounded-full inline-flex items-center justify-center bg-slate-200 text-slate-600"><Icon name="chart" size={12} /></span>
                  <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-slate-600">Net</span>
                </span>
                <span data-notranslate className={'text-[16px] font-extrabold tabular-nums ' + (totals.net < 0 ? 'text-rose-700' : 'text-slate-900')}>
                  {formatPointsPlain(totals.net)} <span className="text-[11px] font-semibold text-slate-500">pts</span>
                </span>
              </div>
            </div>
            <div className="hidden @2xl:inline-flex items-stretch rounded-xl border border-slate-200 overflow-hidden">
              {[{ l: 'In', v: totals.in, bg: 'bg-emerald-50/70', lc: 'text-emerald-600', c: 'text-emerald-700' },
                { l: 'Out', v: totals.out, bg: 'bg-rose-50/70', lc: 'text-rose-600', c: 'text-rose-700' },
                { l: 'Net', v: totals.net, bg: 'bg-slate-50', lc: 'text-slate-500', c: totals.net < 0 ? 'text-rose-700' : 'text-slate-900' }].map(function (t, ti) {
                return (
                  <span key={t.l} className="flex items-stretch">
                    {ti > 0 && <span aria-hidden="true" className="w-px bg-slate-200" />}
                    <span className={'inline-flex items-baseline gap-1.5 px-3 py-1.5 ' + t.bg}>
                      <span className={'text-[11px] font-bold uppercase tracking-[0.08em] ' + t.lc}>{t.l}</span>
                      <span data-notranslate className={'text-[13px] font-bold tabular-nums ' + t.c}>{formatPoints(t.v)}</span>
                    </span>
                  </span>
                )
              })}
            </div>
          </div>
        </div>

        {loading ? (
          <div className="p-4 space-y-2.5">
            {[0, 1, 2, 3, 4].map(function (i) { return <div key={i} className="ambria-skeleton h-[56px] rounded-xl" /> })}
          </div>
        ) : visible.length === 0 ? (
          <div className="px-4 py-16 text-center">
            <Icon name="banknote" size={26} className="mx-auto text-slate-300" />
            <p className="mt-2 text-[13px] font-bold text-slate-600">No transactions in this range</p>
            <p className="mt-0.5 text-[12px] font-medium text-slate-400">Widen the dates, or clear the quick filters.</p>
          </div>
        ) : (
          <>
          {/* Phone width: one card per transaction instead of a 960px table
              scrolled sideways — who and what, the amount, the chips, when
              and by whom, and Checked. The table takes over from @2xl. */}
          <div className="@2xl:hidden bg-slate-50/80 p-2 space-y-2">
            {pageRows.map(function (r) {
              var isIn = r.direction === 'in'
              var src = SOURCE_META[r.source] || { label: r.source, icon: 'wallet', tone: CHIP_NEUTRAL }
              var m = MODE_META[r.mode] || { label: r.mode || '\u2014', icon: 'wallet', tone: CHIP_NEUTRAL }
              var who = r.recorded_by || r.collector_name || ''
              return (
                <div key={r.key} onClick={function () { openRow(r) }}
                  className="flex gap-2.5 p-3 rounded-2xl bg-white border border-slate-200/80 shadow-[0_1px_3px_rgba(15,23,42,0.05)] cursor-pointer active:bg-indigo-50/40 transition-colors">
                  <span className={'shrink-0 mt-0.5 w-9 h-9 rounded-full inline-flex items-center justify-center ' +
                    (isIn ? 'bg-emerald-50 text-emerald-600' : 'bg-rose-50 text-rose-600')}
                    title={isIn ? 'Money in' : 'Money out'}>
                    <Icon name="arrowRight" size={16} className={isIn ? 'rotate-90' : '-rotate-90'} />
                  </span>
                  <div className="flex-1 min-w-0">
                    {/* A collection card led with the function TYPE ("WEDDING")
                        and buried who/when/where in a second line below the
                        description -- backwards for scanning a stack of these:
                        the receipt, the date, the guest and the venue are what
                        tell two "WEDDING"s apart, so those lead now, and the
                        function type + free-text description (which already
                        repeats the type half the time, e.g. "... -- WEDDING")
                        move below as the detail. Non-collection rows (vendor/
                        salary/expense) are unaffected -- there's no event to
                        pull this from. */}
                    {(function () {
                      var isCollectionRow = r.source === 'collection'
                      var ei = r._eventInfo || {}
                      var topBits = isCollectionRow ? [
                        r._receiptNo ? '#' + r._receiptNo : null,
                        ei.function_date ? formatDate(ei.function_date) : null,
                        venueLabelWithCode(ei.venue_name), ei.location, ei.session,
                      ].filter(Boolean) : []
                      var headline = (isCollectionRow && ei.client_name) ? ei.client_name : r.party_name
                      return (
                        <>
                          <div className="flex items-start justify-between gap-3">
                            <p className="min-w-0 font-display text-[15px] font-bold text-slate-900 leading-snug break-words">{headline}</p>
                            <span data-notranslate className={'shrink-0 text-[17px] font-extrabold tabular-nums ' + (isIn ? 'text-emerald-700' : 'text-rose-700')}>
                              {isIn ? '+ ' : '\u2212 '}{pts(r.amount_paise || 0)}
                            </span>
                          </div>
                          {topBits.length > 0 && (
                            <p className="mt-0.5 text-[11.5px] text-indigo-600 leading-snug break-words">{topBits.join(' \u00b7 ')}</p>
                          )}
                          {isCollectionRow && r.party_name && (
                            <p className="mt-1.5 text-[12.5px] font-bold text-slate-600">{r.party_name}</p>
                          )}
                          <DescriptionNote text={r.description} truncate={false} className="mt-0.5" />
                        </>
                      )
                    })()}
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      <span className={CHIP_SM + src.tone}><Icon name={src.icon} size={11} className="shrink-0" />{src.label}</span>
                      <span className={CHIP_SM + r.type_tone}>{r.type_icon && <Icon name={r.type_icon} size={11} className="shrink-0" />}{r.type_label}</span>
                      <span className={CHIP_SM + m.tone}><Icon name={m.icon} size={11} className="shrink-0" />{m.label}</span>
                      {r._cancelled && <span className={CHIP_SM + TONE.red}><Icon name="close" size={11} className="shrink-0" />Cancelled</span>}
                    </div>
                    <div className="mt-2.5 flex items-center justify-between gap-2">
                      {/* When and by whom, each with its icon. */}
                      <p className="min-w-0 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] font-semibold text-slate-600" data-notranslate>
                        <span className="inline-flex items-center gap-1"><Icon name="calendar" size={12} className="text-slate-400" />{formatDate(r.date)}</span>
                        {timeOf(r.logged_at) && <span className="inline-flex items-center gap-1"><Icon name="clock" size={12} className="text-slate-400" />{timeOf(r.logged_at)}</span>}
                        {who && <span className="inline-flex items-center gap-1 min-w-0"><Icon name="user" size={12} className="text-slate-400" /><span className="truncate">{who}</span></span>}
                      </p>
                      <span className="shrink-0 flex items-center gap-1.5" onClick={function (ev) { ev.stopPropagation() }}>
                        <EnteredMark
                          entered={!!r.tally_entered_by}
                          enteredByName={r._enteredByName}
                          enteredAt={r.tally_entered_at}
                          canToggle={canMarkEntered}
                          canUnenter={r.tally_entered_by === profile.id || isAdmin}
                          busy={enteringKey === r.key}
                          onToggle={function () { toggleEntered(r) }}
                        />
                        <CheckedStamp
                          variant="stamp"
                          compact
                          checked={!!r.checked_by}
                          checkerName={r._checkedByName}
                          checkedAt={r.checked_at}
                          canToggle={canMarkChecked}
                          canUncheck={r.checked_by === profile.id || isAdmin}
                          busy={checkingKey === r.key}
                          onToggle={function () { toggleChecked(r) }}
                        />
                      </span>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          <div className="hidden @2xl:block overflow-x-auto ambria-thin-scroll">
            {/* Pinning every column but one made that one the drain: on a
                1600px panel the particulars held seven hundred pixels of
                nothing after a six-word line, while the chips beside it sat
                jammed against their own edges. Proportions instead, so the
                slack is shared out and every column's spare space reads as
                padding rather than as a hole in one of them. */}
            <table className="w-full min-w-[860px] table-fixed">
              <colgroup>
                <col className="w-[3%]" />
                <col className="w-[32%]" />
                <col className="w-[18%]" />
                <col className="w-[8%]" />
                <col className="w-[14%]" />
                <col className="w-[25%]" />
              </colgroup>
              <thead className="sticky top-0 z-10 bg-slate-50 border-y border-slate-200">
                <tr>
                  <th className="px-3 py-2.5"><span className="sr-only">Direction</span></th>
                  <th className="px-3 py-2.5 text-left text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500 whitespace-nowrap">Particulars</th>
                  {['Type', 'Mode', 'Added by'].map(function (h, hi) {
                    return (
                      <th key={h}
                        className={'px-3 py-2.5 text-left text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500 whitespace-nowrap ' +
                          (hi === 0 ? 'border-l border-slate-200' : '')}>{h}</th>
                    )
                  })}
                  <th className="px-3 py-2.5 text-right text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500 whitespace-nowrap">Amount (pts)</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map(function (r) {
                  var isIn = r.direction === 'in'
                  var src = SOURCE_META[r.source] || { label: r.source, icon: 'wallet', tone: CHIP_NEUTRAL }
                  var who = r.recorded_by || r.collector_name || ''
                  return (
                    <tr key={r.key} onClick={function () { openRow(r) }}
                      className="border-b border-slate-100 last:border-b-0 cursor-pointer hover:bg-indigo-50/40 transition-colors">

                      {/* Which way the money went, before you have read a word
                          of the row. The sign on the amount says the same thing
                          at the far end of a wide line, which is a long way to
                          carry one character. */}
                      <td className="px-3 py-2.5 align-top">
                        <span className={'w-7 h-7 rounded-full inline-flex items-center justify-center ' +
                          (isIn ? 'bg-emerald-50 text-emerald-600' : 'bg-rose-50 text-rose-600')}
                          title={isIn ? 'Money in' : 'Money out'}>
                          <Icon name="arrowRight" size={14} className={isIn ? 'rotate-90' : '-rotate-90'} />
                        </span>
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        {/* Particulars takes every pixel the fixed columns
                            leave, which on a wide panel is a line that runs
                            out of words long before it runs out of column.
                            Capped, the slack becomes the gutter before the
                            chips rather than a hole inside the sentence. */}
                        <div className="min-w-0">
                          {/* Same lead-with-who/when/where swap as the phone
                              card above: the function type ("WEDDING") and
                              description move below the receipt/date/guest/
                              venue line, since those are what actually tell
                              two same-named functions apart in a scanned list. */}
                          {(function () {
                            var isCollectionRow = r.source === 'collection'
                            var ei = r._eventInfo || {}
                            var topBits = isCollectionRow ? [
                              r._receiptNo ? '#' + r._receiptNo : null,
                              ei.function_date ? formatDate(ei.function_date) : null,
                              venueLabelWithCode(ei.venue_name),
                              ei.location,
                              ei.session,
                            ].filter(Boolean) : []
                            var headline = (isCollectionRow && ei.client_name) ? ei.client_name : r.party_name
                            return (
                              <>
                                <p className="font-display text-[13px] font-bold text-slate-900 leading-snug break-words">{headline}</p>
                                {topBits.length > 0 && (
                                  <p className="mt-0.5 text-[11.5px] text-indigo-600 leading-snug break-words">{topBits.join(' · ')}</p>
                                )}
                                {isCollectionRow && r.party_name && (
                                  <p className="mt-1 text-[12px] font-bold text-slate-600">{r.party_name}</p>
                                )}
                                <DescriptionNote text={r.description} truncate={false} className="mt-0.5" />
                              </>
                            )
                          })()}
                          {r.source === 'collection' && r._imgUrl && (
                            r._imgIsVoice ? (
                              <audio src={r._imgUrl} controls onClick={function (ev) { ev.stopPropagation() }}
                                className="mt-1.5 h-8 w-full max-w-[220px]" />
                            ) : (
                              <span className="block mt-1.5 w-10">
                                <HoverZoomThumb url={r._imgUrl}
                                  onClick={function (ev) { ev.stopPropagation(); setEnlargedImg(r._imgUrl) }}
                                  className="w-10 h-10 rounded border border-slate-200 object-cover cursor-zoom-in hover:border-indigo-400 transition-colors" />
                              </span>
                            )
                          )}
                          {/* A ledger without a date on the row is a list of
                              amounts. With the column gone it says it here,
                              quietly, under the thing it dates. */}
                          <p className="mt-0.5 text-[11px] text-slate-400" data-notranslate>
                            {formatDate(r.date)}{timeOf(r.logged_at) ? ' · ' + timeOf(r.logged_at) : ''}
                          </p>
                        </div>
                      </td>

                      <td className="px-3 py-2.5 align-top border-l border-slate-100">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {/* The type chip says what happened; this one says
                              what the name in the row before it refers to.
                              "Carpet Sharma" and "WEDDING" were reading as the
                              same kind of thing. */}
                          {/* Staff, Vendor, Event and Employee are four
                              different widths, so the chip after them started
                              at a different place on every row and the column
                              read as a ragged edge. The first chip is floored
                              at the width of the longest of the four. */}
                          <span className={CHIP + 'min-w-[104px] ' + src.tone}>
                            <Icon name={src.icon} size={12} className="shrink-0" />
                            {src.label}
                          </span>
                          <span className={CHIP + r.type_tone}>
                            {r.type_icon && <Icon name={r.type_icon} size={12} className="shrink-0" />}
                            {r.type_label}
                          </span>
                          {r._cancelled && (
                            <span className={CHIP + TONE.red}>
                              <Icon name="close" size={12} className="shrink-0" />
                              Cancelled
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        {(function () {
                          var m = MODE_META[r.mode] || { label: r.mode || '\u2014', icon: 'wallet', tone: CHIP_NEUTRAL }
                          return (
                            <span className={CHIP + m.tone}>
                              <Icon name={m.icon} size={12} className="shrink-0" />
                              {m.label}
                            </span>
                          )
                        })()}
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        {/* Every name at one weight. Dimming the ones that
                            repeat the party — a wallet-funded expense is spent
                            and recorded by the same person — made two thirds of
                            the column look disabled, and a column you read
                            straight down cannot be half faded. */}
                        {who
                          ? <span className="block min-w-0 text-[12px] font-bold text-slate-700 truncate">{who}</span>
                          : <span className="text-[12px] text-slate-300">—</span>}
                      </td>

                      <td className="px-3 py-2.5 align-top text-right whitespace-nowrap">
                        <span data-notranslate className={'block text-[14px] font-bold tabular-nums ' + (isIn ? 'text-emerald-700' : 'text-rose-700')}>
                          {isIn ? '+ ' : '− '}{pts(r.amount_paise || 0)}
                        </span>
                        {((canMarkEntered || r.tally_entered_by) || (canMarkChecked || r.checked_by)) && (
                          <span className="mt-1.5 inline-flex items-center justify-end gap-2" onClick={function (ev) { ev.stopPropagation() }}>
                            {(canMarkEntered || r.tally_entered_by) && (
                              <EnteredMark
                                entered={!!r.tally_entered_by}
                                enteredByName={r._enteredByName}
                                enteredAt={r.tally_entered_at}
                                canToggle={canMarkEntered}
                                canUnenter={r.tally_entered_by === profile.id || isAdmin}
                                busy={enteringKey === r.key}
                                onToggle={function () { toggleEntered(r) }}
                              />
                            )}
                            {(canMarkChecked || r.checked_by) && (
                              <CheckedStamp
                                variant="stamp"
                                checked={!!r.checked_by}
                                checkerName={r._checkedByName}
                                checkedAt={r.checked_at}
                                canToggle={canMarkChecked}
                                canUncheck={r.checked_by === profile.id || isAdmin}
                                busy={checkingKey === r.key}
                                onToggle={function () { toggleChecked(r) }}
                              />
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          </>
        )}

        {!loading && visible.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 border-t border-slate-200 bg-slate-50/60">
            <p className="text-[12px] font-semibold text-slate-500" data-notranslate>
              Showing {firstShown}–{lastShown} of {visible.length} transaction{visible.length === 1 ? '' : 's'}
            </p>
            {pageCount > 1 && (
              <div className="flex items-center gap-1">
                <button type="button" disabled={pageNow === 1} onClick={function () { goPage(pageNow - 1) }}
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
                      data-notranslate>{b}</button>
                  )
                })}
                <button type="button" disabled={pageNow === pageCount} onClick={function () { goPage(pageNow + 1) }}
                  aria-label="Next page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {detailTarget && (function () {
        var r = detailTarget.row
        var meta = r._metadata || {}
        return createPortal((
          <div className="fixed inset-0 z-[9998] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4"
            onClick={closeDetail}>
            <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md p-5 space-y-3 max-h-[90vh] overflow-y-auto"
              onClick={function (ev) { ev.stopPropagation() }}>
              <div className="flex items-start justify-between gap-2">
                <h3 className="flex items-center gap-2 text-base font-bold text-gray-900">
                  {r.type_label}
                  {r._cancelled && <span className={CHIP + TONE.red}><Icon name="close" size={12} className="shrink-0" />Cancelled</span>}
                </h3>
                <button onClick={closeDetail} className="text-gray-400 hover:text-gray-600 text-lg leading-none">✕</button>
              </div>
              <p className={"text-2xl font-bold " + (r.direction === 'in' ? "text-green-700" : "text-gray-900")}>
                {r.direction === 'in' ? '+' : '-'}{formatPoints(r.amount_paise || 0)}
              </p>
              <div className="space-y-1.5 text-sm">
                {r.source === 'collection' && r._receiptNo && (
                  <div className="flex justify-between"><span className="text-gray-500">Receipt #</span><span className="font-medium text-gray-800">{r._receiptNo}</span></div>
                )}
                <div className="flex justify-between"><span className="text-gray-500">Collection Date</span><span className="font-medium text-gray-800">{formatDate(r.date)}</span></div>

                {r.source === 'collection' && detailTarget.event && (
                  <>
                    <p className="pt-2 mt-1 border-t border-gray-200 text-[11px] font-bold uppercase tracking-wide text-gray-600">Function details</p>
                    {detailTarget.event.contract_no && (
                      <div className="flex justify-between"><span className="text-gray-500">Contract #</span><span className="font-medium text-gray-800">{detailTarget.event.contract_no}</span></div>
                    )}
                    <div className="flex justify-between"><span className="text-gray-500">Function date</span><span className="font-medium text-gray-800">{formatDate(detailTarget.event.function_date)}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Client</span><span className="font-medium text-gray-800">{detailTarget.event.client_name || '—'}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Venue</span><span className="font-medium text-gray-800">{detailTarget.event.venue_name || '—'}</span></div>
                    {detailTarget.event.location && (
                      <div className="flex justify-between"><span className="text-gray-500">Sub-venue</span><span className="font-medium text-gray-800">{detailTarget.event.location}</span></div>
                    )}
                    {detailTarget.event.created_user_name && (
                      <div className="flex justify-between"><span className="text-gray-500">Sales person</span><span className="font-medium text-gray-800">{detailTarget.event.created_user_name}</span></div>
                    )}
                  </>
                )}

                {r.source === 'collection' && <p className="pt-2 mt-1 border-t border-gray-200 text-[11px] font-bold uppercase tracking-wide text-gray-600">Other details</p>}
                <div className="flex justify-between"><span className="text-gray-500">Party</span><span className="font-medium text-gray-800">{r.party_name}</span></div>
                <div className="flex justify-between"><span className="text-gray-500">Mode</span><span className="font-medium text-gray-800">{(MODE_META[r.mode] || {}).label || '—'}</span></div>
                {r._bankPaymentType && (
                  <div className="flex justify-between"><span className="text-gray-500">Payment Type</span><span className="font-medium text-gray-800">{r._bankPaymentType}</span></div>
                )}
                {r.description && (
                  <div className="flex justify-between gap-3"><span className="text-gray-500 flex-shrink-0">Description</span><span className="font-medium text-gray-800 text-right">{r.description}</span></div>
                )}
                {meta.reason && (
                  <div className="flex justify-between gap-3"><span className="text-gray-500 flex-shrink-0">Reason</span><span className="font-medium text-gray-800 text-right">{meta.reason}</span></div>
                )}
                {meta.salary_month && (
                  <div className="flex justify-between"><span className="text-gray-500">Salary month</span><span className="font-medium text-gray-800">{meta.salary_month}</span></div>
                )}
                {r.source === 'collection' && (
                  <div className="flex justify-between"><span className="text-gray-500">{(r.type_label === 'Collection Cancelled' || r.type_label === 'Extra Plate Cancelled') ? 'Cancelled by' : 'Collected by'}</span><span className="font-medium text-gray-800">{detailTarget.loading ? '…' : (detailTarget.collectorName || '—')}</span></div>
                )}
                {r.source === 'collection' && r._isEpc && r._epc && (
                  <div className="flex justify-between"><span className="text-gray-500">Extra plates</span><span className="font-medium text-gray-800">{r._epc.extras_charged}</span></div>
                )}
              </div>
              {(meta.payment_images || meta.deduction_image) && (
                <div className="border-t border-gray-200 pt-3">
                  <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Proof</p>
                  <PaymentProofThumbs meta={meta} />
                </div>
              )}
              {r.source === 'collection' && r._imgUrl && (
                <div className="border-t border-gray-200 pt-3">
                  <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Receipt {r._imgIsVoice ? '(voice note)' : 'Image'}</p>
                  {r._imgIsVoice ? (
                    <audio src={r._imgUrl} controls className="w-full h-8" />
                  ) : (
                    <img src={r._imgUrl} alt="receipt"
                      onClick={function (ev) { ev.stopPropagation(); setEnlargedImg(r._imgUrl) }}
                      className="w-full max-h-64 object-contain rounded border border-gray-200 cursor-zoom-in bg-gray-50" />
                  )}
                </div>
              )}
              <p className="text-[10px] text-gray-400 pt-1">Logged {formatDateTime(r.logged_at)}</p>
            </div>
          </div>
        ), document.body)
      })()}

      {enlargedImg && createPortal((
        <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4" onClick={function () { setEnlargedImg(null) }}>
          <img src={enlargedImg} alt="" className="max-w-full max-h-[80vh] rounded-lg" />
        </div>
      ), document.body)}

      {expenseDetailModal}
    </div>
  )
}

export default PaymentsLedger
