import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase, fetchAll } from '../../lib/supabase'
import { fetchPickableDepartments } from '../../lib/departments'
import { Badge } from '../../components/ui/Badge'
import { formatDate, formatPaise, titleCase } from '../../lib/format'
import Modal from '../../components/ui/Modal'
import { appConfirm } from '../../components/ui/AppDialog'
import { hasPerm } from '../../lib/permissions'
import { useReferenceData } from '../../lib/referenceData.jsx'
import EnteredMark from '../../components/ui/EnteredMark'
import Icon from '../../components/ui/Icon'
import EventLedger from '../expenses/EventLedger'
import EventDatePicker from '../../components/ui/EventDatePicker'
import { fetchContractBalanceSummary, fetchConsolidatedContractBalance, fetchContractBalancesBatch, fetchLmsCollected, fetchLmsCollectedCached, fetchLmsCollectedBulkMap, lmsBulkLookup, settleAcrossChannels, isLmsRowCancelled, reconcileFunctionAddons } from '../../lib/contractBalance'
// LMS answers: the shared 30-min cache in lib/contractBalance (the detail
// view reads the same one, so a contract checked here opens instantly)
var cachedLmsCollected = fetchLmsCollectedCached
// 'Plates used' per contract for this session, so reopening a contract shows
// it at once while a fresh count loads
var PLATES_USED_CACHE = {}
import { generateContractStatementPdf } from '../../lib/pdfContractStatement'
import { computePlateSummary } from '../../lib/plateInfo'
import { buildContractDetailsXlsx, buildAddonListXlsx, deliverContractExportFile } from '../../lib/contractExport'

// The list's columns from sm up: event, contract, date, venue, balance, Tally.
// date pickers sitting inside the one 'Function date' field: no box of their own
var DATE_TRIGGER = { height: 34, border: 'none', background: 'transparent', borderRadius: 8, paddingTop: 0, paddingBottom: 0, paddingLeft: 6, paddingRight: 6, fontWeight: 600 }
// event/client | contract no | event date | venue | details | balance | status
// (the table layout only from xl: with the sidebar open, a tablet is too
// narrow for seven columns -- it gets the stacked phone card instead)
var COLS = 'xl:grid-cols-[minmax(0,1.6fr)_112px_138px_minmax(0,1.3fr)_minmax(0,1.25fr)_150px_112px]'
var MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// 'YYYY-MM-DD' -> the calendar tile's parts
function dateParts(d) {
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ''))
  return m ? { day: String(Number(m[3])), mon: MON3[Number(m[2]) - 1], yr: m[1] } : null
}
var CTL = 'h-10 rounded-xl border border-slate-200 bg-white text-[13.5px] text-slate-800 focus:outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-900/5'

// the row's left edge, so the department reads before the text does
var DEPT_EDGE = {
  Venue: 'before:bg-blue-500',
  Decor: 'before:bg-purple-500',
  Catering: 'before:bg-amber-500',
  Entertainment: 'before:bg-pink-500',
}
var DEPT_BADGE = {
  Venue: 'bg-blue-100 text-blue-700',
  Decor: 'bg-purple-100 text-purple-700',
  Catering: 'bg-amber-100 text-amber-700',
  Entertainment: 'bg-pink-100 text-pink-700',
}

// A live, reconciled balance (fn_event_group_balance-backed, same shape
// fetchContractBalanceSummary/fetchContractBalancesBatch return) turned into
// one true-scale settled/due/surplus figure for the list's own Balance
// column. Thin wrapper around reconcileFunctionAddons (lib/contractBalance.js)
// -- the one shared place this math lives now, used by the list here, the
// detail view's Settled badge, its own Balance box breakdown, and the print
// statement, after those each grew their own near-duplicate copy of it (see
// reconcileFunctionAddons' own comment for the live mismatches that caused).
function reconciledDueDisplay(lb, functionAddonsTotalPaise) {
  var r = reconcileFunctionAddons(lb, functionAddonsTotalPaise)
  if (!r) return null
  if (r.totalPendingPaise > 0) return { settled: false, amountPaise: r.totalPendingPaise, label: 'due' }
  if (r.pendingBankPaise <= 0 && r.surplusPaise > 0) return { settled: false, amountPaise: r.surplusPaise, label: 'surplus' }
  return { settled: true }
}

var CONTRACT_SELECT = 'id, lms_event_id, contract_no, contract_date, function_date, department, contract_type, ' +
  'venue_name, location, contact_person, contact_number, secondary_contact, event_name, client_name, session, ' +
  'catering, total_plates, complementary_plates, extra_plates_charge, balance_received, balance_bank, ' +
  'balance_amount, status, synced_at, created_user_name, created_by_lms_id, ppt_link, pdf_link, enquiry_mode, priority, address, ' +
  'is_tentative, tentative_created_by, pax, function_type, merged_into_id, tally_entered_by, tally_entered_at, ' +
  'menu_rate_paise, venue_rental_paise, decor_amount_paise, entertainment_amount_paise, tentative_created_at, ' +
  'venue_menu_paise, addons_json, total_amount_paise, net_amount_paise, tax_amount_paise, lms_full_value, ' +
  'manual_addon_contract_no, manual_addon_department, manual_venue_link_contract_no'

// LMS's own indoor/outdoor flag — confirmed directly against the live API:
// every department returns a `lead_type` field, "I" (one of Ambria's own
// venues) or "O" (an external/off-site booking), which sync-events already
// pulls in under `contract_type` (mapRow in supabase/functions/sync-events,
// `e[dep.d + "lead_type"]`). It was never decoded anywhere it's shown — a
// blank event_name fell back to the raw letter as a title. This is the
// authoritative signal; venue_name string-matching was a guess and is gone.
function venueTypeLabel(v) {
  return v === 'I' ? 'Indoor' : v === 'O' ? 'Outdoor' : v
}

// India's financial year, Apr 1 -> Mar 31, keyed by its start year (2026 for
// FY 2026-27). Pure/module-level so the Filters dropdown's option list and
// load()'s own query bound can both derive the same ranges from the same
// start-year key without recomputing the "what's current" logic twice.
function fyStartYearOf(d) { return d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1 }
function currentFyStartYear() { return fyStartYearOf(new Date()) }
function fyRange(startYear) { return { from: startYear + '-04-01', to: (startYear + 1) + '-03-31' } }
function fyLabel(startYear) { return 'FY ' + startYear + '-' + String(startYear + 1).slice(-2) }

// A flat, un-grouped list of every synced LMS contract — Events.jsx clusters
// same-guest functions into one card and hides most contract fields behind
// two levels of drill-down (group → function). This is the other view: one
// row per contract, click through to see every field events_safe carries,
// for whoever needs the raw contract detail rather than the day-of grouping.
function ContractList({ profile, deepLinkContractId }) {
  var [contracts, setContracts] = useState([])
  var [loading, setLoading] = useState(true)
  var [departments, setDepartments] = useState([])
  var [search, setSearch] = useState('')
  var [venueFilter, setVenueFilter] = useState('')
  var [deptFilter, setDeptFilter] = useState('')
  var [venueTypeFilter, setVenueTypeFilter] = useState('')
  var [salesFilter, setSalesFilter] = useState('')
  var [sessionFilter, setSessionFilter] = useState('')
  var [tentativeFilter, setTentativeFilter] = useState('')
  // events_safe filters lms_cancelled_at IS NULL at the VIEW level, so the
  // normal load() below can never return a cancelled row no matter what
  // this is set to -- it's a separate raw-events fetch (see load()),
  // off by default so the common case stays exactly one query.
  var [showCancelled, setShowCancelled] = useState(false)
  // Toggling showCancelled fires a slower load() (an extra query) right
  // alongside the plain dateFrom-triggered one it can race with -- without
  // this, switching the filter on then quickly back off could still have
  // the slower "on" response land last and leave cancelled rows on screen
  // under a filter that now reads "Hide cancelled". Bumped at the start of
  // every load() call; a response only gets applied if it's still the most
  // recent one requested.
  var loadSeq = useRef(0)
  // '' means "All financial years"; otherwise a start-year key (see
  // fyStartYearOf) -- defaults to the current FY so the list opens scoped to
  // it rather than silently fetching the whole contract history, same intent
  // as the date floor removed above but visible (counted in filterCount,
  // clearable) instead of invisible.
  var [fyFilter, setFyFilter] = useState(function () { return String(currentFyStartYear()) })
  var [dateFrom, setDateFrom] = useState('')
  var [dateTo, setDateTo] = useState('')
  var [filtersOpen, setFiltersOpen] = useState(false)
  var [page, setPage] = useState(1)
  var [perPage, setPerPage] = useState(25)
  var [exportingDetails, setExportingDetails] = useState(false)
  var [exportingAddons, setExportingAddons] = useState(false)
  // No auto-scroll here (unlike some other lists) -- browsing contracts
  // often means jumping across several pages in a row, and snapping the
  // view back to the top after every single page change fights that
  // instead of helping it.
  function goPage(p) {
    setPage(p)
  }
  var [pageJump, setPageJump] = useState('')
  var [selected, setSelected] = useState(null)
  // The matched Decor/Entertainment groups folded into selected's own Venue
  // group (see the consolidation pass above), or null for a standalone
  // contract / a non-Venue selection. { Decor: [group,...], Entertainment: [group,...] }
  var [selectedAddons, setSelectedAddons] = useState(null)
  // Every OTHER Venue group manually linked to this one (fn_link_venue_contracts,
  // see the fold pass below) -- each one a genuinely separate real booking
  // (its own contract_no, often its own venue entirely) for the same deal,
  // not an add-on. Folded into Balance/plates/collections/print the same way
  // an add-on is, under its own key so it never gets mixed into the
  // Decor/Entertainment-specific UI (the "+N add-ons" chip, missingAddonDepts,
  // etc). A primary can now have any number of linked secondaries (the RPC's
  // old one-secondary-per-primary cap was removed), so this is an array --
  // empty for a contract with no linked sibling.
  var [selectedLinkedVenues, setSelectedLinkedVenues] = useState([])
  // Every function row in selected's own group (see groupsMap above) -- just
  // selected itself for a single-function contract, but the full sibling set
  // for a multi-function one (e.g. Lunch+Dinner+Sagan under one contract_no),
  // which neither selected nor selectedAddons carries on its own. Only ever
  // used by the print export's new Functions section.
  var [selectedGroupRows, setSelectedGroupRows] = useState(null)
  // LMS's own Decor/Entertainment "Total Deal Amount" (total_amount_paise)
  // is entered at half the real value as a matter of habit (confirmed
  // live: contract #00374's Deal Amount 95000 vs. its own true 190000) --
  // same "store the hidden figure, reveal on request" treatment as the
  // cashX10 toggle elsewhere (EventLedger.jsx, GroupPnL.jsx), not a blanket
  // correction baked into the sync, since it's an opt-in reveal rather
  // than an assumed-universal fix.
  var [pkgX2, setPkgX2] = useState(false)
  var [showFinancials, setShowFinancials] = useState(false)
  var [printing, setPrinting] = useState(false)
  // Manual add-on linking (fn_link_addon_contract/fn_unlink_addon_contract) --
  // for when the automatic guest+venue+date match (see the grouping pass
  // above) misses and a Decor/Entertainment contract needs pointing at its
  // Venue contract by hand. Linking itself now only ever happens through the
  // list's own checkbox "Merge selected" (submitMergeSelected below) -- the
  // single-contract search-and-link UI this used to back is gone, Unlink is
  // all that's left here.
  var [unlinkingAddon, setUnlinkingAddon] = useState(false)
  // Multi-select merge from the list itself -- same fn_link_addon_contract
  // under the hood as the single-contract "Link to a Venue contract" search,
  // just picking both ends of the link from checkboxes instead of a search
  // box. Holds each selected group's own representative id (g.rows[0].id).
  var [mergeSelectIds, setMergeSelectIds] = useState([])
  var [merging, setMerging] = useState(false)
  var [liveBalance, setLiveBalance] = useState(null)
  var [liveBalanceLoading, setLiveBalanceLoading] = useState(false)
  // Each Add-on card's own live balance, keyed by 'department|contract_no' --
  // see the effect below.
  var [addonLiveBalances, setAddonLiveBalances] = useState({})
  // Live reconciled balance for whatever page of rows is currently shown in
  // the list (one batched RPC call, not one per row) -- keyed by the row's
  // own primary contract id. Used to be a fallback to events.balance_amount
  // (LMS's own, possibly-stale figure) while this hadn't loaded yet --
  // removed: that fallback is styled identically to the real figure, so a
  // contract whose own detail view read Settled briefly (or, if this fetch
  // ever errors, indefinitely) showed a confident-looking "due" sourced from
  // LMS's own snapshot instead, which doesn't know about a Function Add-on
  // or even our own collection corrections. listBalancesLoading instead
  // drives a plain loading placeholder until this is ready -- no number at
  // all beats a wrong one. See fetchContractBalancesBatch's own notes on why
  // this doesn't fold in LMS-only payments or a Venue row's own Add-on
  // contracts the way the detail panel's Balance box does.
  var [listBalances, setListBalances] = useState({})
  var [listBalancesLoading, setListBalancesLoading] = useState(false)
  // due rows shown with Ops' own figure while their LMS check is still out
  var [lmsChecking, setLmsChecking] = useState({})
  // The real Extra Plate Collect history for this contract (ExtraPlateCollect.jsx,
  // fn_extra_plate_collect) -- distinct from extra_plates_charge (just LMS's
  // own rate, shown in the field list below). fn_extra_plate_collect already
  // posts every collection to event_ledger too, so this is already folded
  // into "Advance received" above -- shown here only as a labeled breakdown
  // of that figure, never added on top of it.
  var [extraPlateCollected, setExtraPlateCollected] = useState(null)
  // Plates actually served -- issued minus returned, same math as the Extra
  // Plate Collect tab's own "Actual" tile (computePlateSummary), pooled
  // across every function under this whole contract (and a linked Venue
  // sibling's, if any) -- distinct from Pax/Extra above, which are just
  // LMS's own per-function booked quota, not what the kitchen actually sent
  // out across the deal.
  var [platesUsed, setPlatesUsed] = useState(null)
  // Function Add-ons (event_addons) -- simple line-item charges (name/qty/
  // rate/amount/description) tagged to one specific function via Events.jsx,
  // not a whole separate Decor/Entertainment contract. Read-only here (add/
  // edit/delete lives only in Events.jsx) -- this just shows what's already
  // there and folds the total into Total Deal, same pool as every other
  // pooled figure (primary + any linked Decor/Entertainment add-on + any
  // linked Venue sibling).
  var [functionAddons, setFunctionAddons] = useState([])
  // Already true-scale paise, no LMS ÷2/÷10 masking convention applies (not
  // LMS-synced data) -- and nothing has ever been collected against a
  // Function Add-on specifically (no collection flow exists for one), so its
  // whole amount is always still due. Computed once here so both the Settled
  // badge (above the Balance box) and the Balance box's own Total Deal/
  // Pending lines agree on the same figure.
  var functionAddonsTotalPaise = functionAddons.reduce(function (s, a) { return s + Number(a.amount_paise || 0) }, 0)

  useEffect(function () {
    setFunctionAddons([])
    if (!selected) return
    var cancelled = false
    var addonGroupsList = [].concat(selectedAddons ? (selectedAddons.Decor || []) : [], selectedAddons ? (selectedAddons.Entertainment || []) : [])
    addonGroupsList = addonGroupsList.concat(selectedLinkedVenues)
    Promise.all(
      [poolIdsFor(selected.contract_no, selected.department, selected.id)]
        .concat(addonGroupsList.map(function (g) { var a = g.rows[0]; return poolIdsFor(a.contract_no, a.department, a.id) }))
    ).then(function (idLists) {
      if (cancelled) return null
      var ids = [].concat.apply([], idLists)
      return supabase.from('event_addons')
        .select('id, event_id, name, qty, rate_paise, amount_paise, description, created_at, events(event_name, function_date)')
        .in('event_id', ids).is('deleted_at', null).order('created_at')
    }).then(function (res) {
      if (cancelled || !res) return
      setFunctionAddons(res.data || [])
    })
    return function () { cancelled = true }
  }, [selected && selected.id, selectedAddons, selectedLinkedVenues])

  useEffect(function () {
    // last figure for this contract shown at once on reopen, then refreshed
    var plateKey = selected ? selected.department + '|' + (selected.contract_no || selected.id) + selectedLinkedVenues.map(function (lv) { return '+' + lv.rows[0].contract_no }).join('') : null
    setPlatesUsed(plateKey && PLATES_USED_CACHE[plateKey] != null ? PLATES_USED_CACHE[plateKey] : null)
    if (!selected) return
    var cancelled = false
    // Queried fresh by contract_no+department (poolIdsFor), not off
    // selectedGroupRows -- that only ever reflects whatever the list's own
    // current date-floor/search/filter state happened to have loaded, so a
    // function outside those filters would silently undercount "Plates
    // used" the same way the print export's own collections pool used to.
    // A linked Venue sibling's own functions pool in here too, the same way
    // its Balance/collections already do.
    Promise.all([poolIdsFor(selected.contract_no, selected.department, selected.id)]
      .concat(selectedLinkedVenues.map(function (lv) { return poolIdsFor(lv.rows[0].contract_no, 'Venue', lv.rows[0].id) })))
      .then(function (idLists) {
        if (cancelled) return
        return computePlateSummary([].concat.apply([], idLists))
      })
      .then(function (summary) {
        if (cancelled) return
        var used = summary ? summary.actual : null
        if (used != null) PLATES_USED_CACHE[plateKey] = used
        setPlatesUsed(used)
      })
    return function () { cancelled = true }
  }, [selected && selected.id, selectedLinkedVenues])

  useEffect(function () {
    setExtraPlateCollected(null)
    if (!selected) return
    var cancelled = false
    ;(async function () {
      var ids = [selected.id]
      if (selected.contract_no) {
        var poolRes = await supabase.from('events').select('id').eq('contract_no', selected.contract_no).eq('department', selected.department)
        if (poolRes.data && poolRes.data.length > 0) ids = poolRes.data.map(function (r) { return r.id })
      }
      // Every linked Venue sibling's own Extra Plate Collect history pools in
      // here too -- otherwise this breakdown quietly stops matching
      // "Advance received" above the moment it includes one (see the
      // live-balance effect, which already pools every linked contract).
      for (var lvi = 0; lvi < selectedLinkedVenues.length; lvi++) {
        var linkedId = selectedLinkedVenues[lvi].rows[0].id
        var linkedContractNo = selectedLinkedVenues[lvi].rows[0].contract_no
        var linkedPoolRes = linkedContractNo
          ? await supabase.from('events').select('id').eq('contract_no', linkedContractNo).eq('department', 'Venue')
          : null
        ids = ids.concat(linkedPoolRes && linkedPoolRes.data && linkedPoolRes.data.length > 0
          ? linkedPoolRes.data.map(function (r) { return r.id })
          : [linkedId])
      }
      var res = await supabase.from('extra_plate_collections').select('total_paise, discount_paise, payment_mode').in('event_id', ids).is('cancelled_at', null)
      if (cancelled) return
      var cash = 0, bank = 0
      ;(res.data || []).forEach(function (r) {
        var net = Number(r.total_paise || 0) - Number(r.discount_paise || 0)
        // Collected cash is logged to event_ledger at the hidden ÷10 scale
        // (see fn_extra_plate_collect's own v_ledger_amt_paise) -- matching
        // that here so this lines up with "Advance received — cash" above,
        // which is shown at that same hidden scale, not the true rupee one.
        if (r.payment_mode === 'cash') cash += Math.round(net / 10)
        else if (r.payment_mode === 'bank') bank += net
      })
      setExtraPlateCollected({ cash: cash, bank: bank })
    })()
    return function () { cancelled = true }
  }, [selected && selected.id, selectedLinkedVenues])

  // Reset the financials disclosure whenever a different contract is opened,
  // so it doesn't stay expanded (showing the previous contract's figures for
  // a flash) across a selection change. The top Balance box reflects the
  // real, reconciled figures (every function under this contract pooled
  // together, LMS's own payment history folded in) — the same numbers "Show
  // financials" reveals in full below — rather than the stale balance_* columns
  // events carries from whatever LMS last synced, so it loads independent of
  // that toggle and whether it's open.
  useEffect(function () {
    setShowFinancials(false)
    setLiveBalance(null)
    setAddonLiveBalances({})
    if (!selected) return
    setLiveBalanceLoading(true)
    // the list already worked this contract's balance out (same pooling and
    // settlement): show it at once, and let the full read below replace it.
    // Only for a contract on its own -- add-ons / a linked Venue pool more in.
    var listFig = listBalances[selected.id]
    if (listFig && !selectedAddons && selectedLinkedVenues.length === 0) {
      setLiveBalance(listFig)
      setLiveBalanceLoading(false)
    }
    var addonPrimaries = selectedAddons
      ? [].concat(selectedAddons.Decor || [], selectedAddons.Entertainment || []).map(function (g) { return g.rows[0] })
      : []
    // Every manually linked sibling Venue contract (fn_link_venue_contracts)
    // pools into this same combined balance exactly like an add-on does --
    // fetchConsolidatedContractBalance doesn't care what department a
    // "primary" row belongs to.
    addonPrimaries = addonPrimaries.concat(selectedLinkedVenues.map(function (lv) { return lv.rows[0] }))
    // fetchConsolidatedContractBalance already reconciles each add-on
    // contract on its own (byContract) on the way to the combined total --
    // keyed here by department|contract_no so each Add-on card's own mini
    // "Balance" line can use the SAME live figure instead of the stale,
    // LMS-synced balance_amount it used to read (see reconciledDueDisplay's
    // own note; no second round trip needed, this was already being
    // computed and thrown away).
    var p = addonPrimaries.length > 0
      ? fetchConsolidatedContractBalance([selected].concat(addonPrimaries)).then(function (r) {
          if (r && r.byContract) {
            var map = {}
            r.byContract.forEach(function (bc) { map[bc.department + '|' + bc.contract_no] = bc.balance })
            setAddonLiveBalances(map)
          }
          return r && r.total
        })
      : fetchContractBalanceSummary(selected.id)
    p.then(function (b) {
      setLiveBalance(b)
      setLiveBalanceLoading(false)
    })
  }, [selected && selected.id, selectedAddons, selectedLinkedVenues])

  // Deep-link from a "new contract synced" notification — pins the view to
  // just that one contract regardless of the normal date-floor/search/filter
  // state, fetched directly by id so it resolves even if the contract falls
  // outside the default list window. Local state (not read straight off the
  // prop) so "Clear" can drop it without needing the parent to forget it too.
  var [filterId, setFilterId] = useState(deepLinkContractId || null)
  var [pinnedContract, setPinnedContract] = useState(null)
  var [pinnedLoading, setPinnedLoading] = useState(false)

  useEffect(function () {
    if (deepLinkContractId) setFilterId(deepLinkContractId)
  }, [deepLinkContractId])

  useEffect(function () {
    if (!filterId) { setPinnedContract(null); return }
    setPinnedLoading(true)
    supabase.from('events_safe').select(CONTRACT_SELECT).eq('id', filterId).maybeSingle()
      .then(function (res) {
        setPinnedContract(res.data || null)
        setSelected(res.data || null)
        setSelectedAddons(null)
        setSelectedLinkedVenues([])
        setSelectedGroupRows(null)
        if (res.data) loadEnteredNames([res.data])
        setPinnedLoading(false)
      })
  }, [filterId])
  var refData = useReferenceData()
  var venueMap = useMemo(function () {
    var m = {}
    refData.venues.filter(function (v) { return v.active }).forEach(function (v) { if (v.name) m[v.name] = v.code })
    return m
  }, [refData.venues])

  var isAdmin = hasPerm(profile?.permsNew, 'events.list')
  var isSysAdmin = hasPerm(profile?.permsNew, 'admin.dashboard')
  var canMarkEntered = hasPerm(profile?.permsNew, 'finance.wallet.mark_entered')
  // Same permission fn_merge_events already gates (Events.jsx) -- linking an
  // add-on contract is the same class of privileged, cross-contract action,
  // just non-destructive (see fn_link_addon_contract's own note).
  var canLinkAddon = hasPerm(profile?.permsNew, 'events.list.merge')
  var canExportContractDetails = hasPerm(profile?.permsNew, 'events.contracts.export_details')
  var canExportAddonList = hasPerm(profile?.permsNew, 'events.contracts.export_addons')
  var canExportStatement = hasPerm(profile?.permsNew, 'exports.contract_statement')
  var userEventDeptNames = (profile?.event_dept_ids || []).map(function (id) {
    var dept = departments.find(function (d) { return d.id === id })
    return dept ? dept.name : null
  }).filter(Boolean)
  var hasEventDeptFilter = !isAdmin && userEventDeptNames.length > 0

  var [enteredNames, setEnteredNames] = useState({})
  var [salespersonNames, setSalespersonNames] = useState({})
  var [enteringId, setEnteringId] = useState(null)
  var [enteredFilter, setEnteredFilter] = useState('')

  // Used to silently cap the list to function_date >= (today - 5 days), so
  // a contract aged out of view on its own once its date rolled past that
  // floor with no way to find it again short of knowing to widen "From" in
  // Filters first -- confirmed live, a search for an older contract by name
  // ("yash") came back "0 contracts" even though the contract genuinely
  // existed, just older than the invisible floor. Removed: the list now
  // fetches every contract regardless of age (fetchAll pages past
  // PostgREST's 1000-row cap instead of the old single .limit(2000), which
  // would itself have silently truncated a full, no-floor history). An
  // explicit "From" date in Filters still narrows what's fetched, same as
  // before, it's just no longer forced on by default.
  useEffect(function () { load() }, [dateFrom, fyFilter, showCancelled])

  async function load() {
    var mySeq = ++loadSeq.current
    setLoading(true)
    // Financial Year narrows the server fetch itself (same floor/ceiling
    // idea the old always-on date floor used, just explicit and visible via
    // the Filters dropdown) -- intersected with a manual "From" if the user
    // also set one, taking whichever bound is tighter. "To" stays client-only
    // (rowMatchesFilters/matchDate below), same as before this change.
    var fyBounds = fyFilter ? fyRange(Number(fyFilter)) : null
    var floorCandidates = [dateFrom, fyBounds ? fyBounds.from : ''].filter(Boolean)
    var effectiveFrom = floorCandidates.length > 0 ? floorCandidates.reduce(function (a, b) { return a > b ? a : b }) : ''
    var effectiveTo = fyBounds ? fyBounds.to : ''
    var mainQuery = supabase.from('events_safe')
      .select(CONTRACT_SELECT)
      .is('merged_into_id', null)
      .order('function_date', { ascending: false })
      .order('id', { ascending: false })
    if (effectiveFrom) mainQuery = mainQuery.gte('function_date', effectiveFrom)
    if (effectiveTo) mainQuery = mainQuery.lte('function_date', effectiveTo)
    var queries = [
      fetchAll(mainQuery),
      fetchPickableDepartments(),
    ]
    if (showCancelled) {
      // events_safe can never answer this (its own WHERE lms_cancelled_at
      // IS NULL is baked into the view) -- same raw `events` table
      // contractBalance.js/functionPicker.js already read directly for the
      // same reason (events_select RLS is USING (true), so this is already
      // a readable table, not a new access path). Capped lower than the
      // main query -- a cancelled contract is only useful here to merge its
      // collections into a live replacement, not to browse at volume.
      var cancelledQuery = supabase.from('events')
          .select(CONTRACT_SELECT)
          .not('lms_cancelled_at', 'is', null)
          .is('merged_into_id', null)
          .order('function_date', { ascending: false })
      if (effectiveFrom) cancelledQuery = cancelledQuery.gte('function_date', effectiveFrom)
      if (effectiveTo) cancelledQuery = cancelledQuery.lte('function_date', effectiveTo)
      queries.push(
        cancelledQuery
          .limit(500)
      )
    }
    // Independent of showCancelled, and always run: a contract someone
    // already merged a cancelled sibling INTO (fn_link_venue_contracts /
    // fn_link_addon_contract) needs that sibling's rows loaded too, or the
    // fold below (venueGroupsByContractKey / anchorGroupsByContractKey)
    // never sees it and the card's Balance box reads as if the merge never
    // happened -- Collect Payment would still show the correct pooled
    // total (functionPicker resolves it via its own direct query,
    // unaffected by what this screen happens to have loaded), so without
    // this the two screens would silently disagree. A manual link is rare,
    // so this is deliberately its own cheap, narrow query rather than
    // folded into the showCancelled fetch above (which only runs when that
    // filter is on, and is capped/scoped to the date floor besides).
    queries.push(
      supabase.from('events')
        .select(CONTRACT_SELECT)
        .not('lms_cancelled_at', 'is', null)
        .is('merged_into_id', null)
        .or('manual_venue_link_contract_no.not.is.null,manual_addon_contract_no.not.is.null')
        .limit(300)
    )
    try {
      var results = await Promise.all(queries)
      if (mySeq !== loadSeq.current) return
      // fetchAll(mainQuery) resolves to a plain array (it throws on error
      // instead of returning one), unlike every other query here which
      // resolves to the usual { data, error } shape.
      var mainRows = results[0], deptRes = results[1]
      var cancelledRes = showCancelled ? results[2] : null
      var linkedCancelledRes = showCancelled ? results[3] : results[2]
      setDepartments(deptRes.data || [])
      var rows = mainRows || []
      var seenCancelledIds = {}
      if (cancelledRes) {
        ;(cancelledRes.data || []).forEach(function (r) {
          seenCancelledIds[r.id] = true
          rows.push(Object.assign({}, r, { _cancelled: true }))
        })
      }
      ;(linkedCancelledRes && linkedCancelledRes.data || []).forEach(function (r) {
        if (seenCancelledIds[r.id]) return
        rows.push(Object.assign({}, r, { _cancelled: true }))
      })
      setContracts(rows)
      loadEnteredNames(rows)
      loadSalespersonNames(rows)
    } catch (e) {
      console.error('CONTRACT_LIST_LOAD_FAIL', e)
      if (mySeq === loadSeq.current) setContracts([])
    }
    if (mySeq === loadSeq.current) setLoading(false)
  }

  // Also resolves tentative_created_by (who created a still-tentative
  // contract, no LMS user id to fall back on the way salespersonOf's chain
  // does) -- reusing this same id->name cache rather than a second RPC
  // round trip, since both are just arbitrary profile ids.
  function loadEnteredNames(rows) {
    var ids = []
    rows.forEach(function (c) {
      if (c.tally_entered_by && ids.indexOf(c.tally_entered_by) === -1) ids.push(c.tally_entered_by)
      if (c.tentative_created_by && ids.indexOf(c.tentative_created_by) === -1) ids.push(c.tentative_created_by)
    })
    if (ids.length === 0) return
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and most entries here were entered by someone
    // else.
    supabase.rpc('fn_profile_names', { p_ids: ids }).then(function (res) {
      var next = {}
      ;(res.data || []).forEach(function (p) { next[p.id] = p.name })
      setEnteredNames(function (prev) { return Object.assign({}, prev, next) })
    })
  }

  // Resolves the real salesperson through profiles.lms_user_id, same chain
  // fn_analytics_contracts (00210) already uses -- created_user_name alone
  // is the name frozen in at sync time, null whenever that LMS user id
  // wasn't mapped to a profile yet (and never re-resolved afterwards), so a
  // mapped profile name here can fill in contracts that badge would
  // otherwise have shown nothing for.
  function loadSalespersonNames(rows) {
    var ids = []
    rows.forEach(function (c) { if (c.created_by_lms_id && ids.indexOf(c.created_by_lms_id) === -1) ids.push(c.created_by_lms_id) })
    if (ids.length === 0) return
    supabase.rpc('fn_profile_names_by_lms_id', { p_lms_ids: ids }).then(function (res) {
      var next = {}
      ;(res.data || []).forEach(function (p) { next[p.lms_user_id] = p.name })
      setSalespersonNames(function (prev) { return Object.assign({}, prev, next) })
    })
  }

  function salespersonOf(c) {
    if (c.created_by_lms_id && salespersonNames[c.created_by_lms_id]) return salespersonNames[c.created_by_lms_id]
    if (c.created_user_name) return c.created_user_name
    return c.created_by_lms_id ? 'LMS user #' + c.created_by_lms_id : null
  }

  async function toggleContractEntered(id) {
    if (enteringId) return
    setEnteringId(id)
    var res = await supabase.rpc('fn_toggle_event_tally_entered', { p_event_id: id })
    setEnteringId(null)
    if (res.error) { alert('Failed: ' + res.error.message); return }
    var patch = res.data
      ? { tally_entered_by: profile.id, tally_entered_at: new Date().toISOString() }
      : { tally_entered_by: null, tally_entered_at: null }
    setContracts(function (prev) { return prev.map(function (c) { return c.id === id ? Object.assign({}, c, patch) : c }) })
    setPinnedContract(function (prev) { return prev && prev.id === id ? Object.assign({}, prev, patch) : prev })
    setSelected(function (prev) { return prev && prev.id === id ? Object.assign({}, prev, patch) : prev })
    // selectedAddons is a snapshot of the group objects taken when the modal
    // opened (see the row click handlers) -- without patching it too, an
    // Add-on Decor/Ent card's own tally mark shows the pre-toggle state
    // until the modal is closed and reopened, and clicking it again would
    // toggle fn_toggle_event_tally_entered right back off.
    setSelectedAddons(function (prev) {
      if (!prev) return prev
      // Same reference back when id isn't one of these add-ons (e.g. the
      // toggle was on the Venue contract itself) -- selectedAddons is a
      // dependency of the live-balance effect, and a new object every
      // single toggle would needlessly reload it (flicker to "Loading…"
      // and re-query every contract) for a click that never touched it.
      var touchesAddons = [].concat(prev.Decor || [], prev.Entertainment || []).some(function (g) { return g.rows.some(function (r) { return r.id === id }) })
      if (!touchesAddons) return prev
      var patchRows = function (rows) { return rows.map(function (r) { return r.id === id ? Object.assign({}, r, patch) : r }) }
      var patchGroups = function (groups) { return (groups || []).map(function (g) { return Object.assign({}, g, { rows: patchRows(g.rows) }) }) }
      return { Decor: patchGroups(prev.Decor), Entertainment: patchGroups(prev.Entertainment) }
    })
    // Same live-patch as selectedAddons above, for every linked Venue
    // sibling's own card.
    setSelectedLinkedVenues(function (prev) {
      // An unrelated contract's toggle must return the exact same `prev`
      // reference -- selectedLinkedVenues is a dependency of four effects
      // (balance, plates, extra-plate-collect, functionAddons), and .map()
      // always returns a new array even when nothing actually changed.
      if (!prev.some(function (lv) { return lv.rows.some(function (r) { return r.id === id }) })) return prev
      return prev.map(function (lv) {
        if (!lv.rows.some(function (r) { return r.id === id })) return lv
        return Object.assign({}, lv, { rows: lv.rows.map(function (r) { return r.id === id ? Object.assign({}, r, patch) : r }) })
      })
    })
    if (res.data && profile.name) setEnteredNames(function (prev) { return Object.assign({}, prev, { [profile.id]: profile.name }) })
  }

  // Every real function row sharing contractNo+department, resync
  // duplicates excluded (merged_into_id IS NULL) -- queried fresh rather
  // than read off whatever a group's own `rows` happens to hold, which only
  // ever reflects the current list's own date-floor/search/filter state
  // (confirmed live: two of three real collections on a multi-function
  // contract were silently dropped from the print, and "Plates used" could
  // undercount the same way, when one sibling function fell outside the
  // list's own filters). fallbackId covers a contract with no contract_no
  // yet (tentative).
  async function poolIdsFor(contractNo, department, fallbackId) {
    if (!contractNo) return [fallbackId]
    var res = await supabase.from('events').select('id')
      .eq('contract_no', contractNo).eq('department', department).is('merged_into_id', null)
    var ids = (res.data || []).map(function (r) { return r.id })
    return ids.length > 0 ? ids : [fallbackId]
  }

  // Mirrors fn_link_venue_contracts' own min(function_date) ... WHERE
  // contract_no = X AND department = 'Venue' AND lms_cancelled_at IS NULL
  // AND merged_into_id IS NULL computation exactly, via one batched query
  // across every selected contract. Used instead of earliestDate(g.rows) to
  // pick the 3+-way merge's primary: g.rows only reflects whatever the
  // list's current date-floor/FY filters happened to load, which can
  // disagree with a contract's real, full pool and make the client elect a
  // different primary than the RPC will -- for 3+ contracts that mismatch
  // can flip primary/secondary roles mid-sequence and leave a confusing
  // partial link.
  async function trueEarliestVenueDates(contractNos) {
    if (contractNos.length === 0) return {}
    var res = await supabase.from('events').select('contract_no, function_date')
      .in('contract_no', contractNos).eq('department', 'Venue')
      .is('lms_cancelled_at', null).is('merged_into_id', null)
    var byContract = {}
    ;(res.data || []).forEach(function (r) {
      if (!r.function_date) return
      if (!byContract[r.contract_no] || r.function_date < byContract[r.contract_no]) byContract[r.contract_no] = r.function_date
    })
    return byContract
  }

  async function unlinkAddon(addonEventId) {
    if (unlinkingAddon) return
    if (!(await appConfirm('Unlink this add-on contract? It goes back to showing its own separate balance.'))) return
    setUnlinkingAddon(true)
    var res = await supabase.rpc('fn_unlink_addon_contract', { p_addon_event_id: addonEventId })
    setUnlinkingAddon(false)
    if (res.error) { alert('Unlink failed: ' + res.error.message); return }
    setSelected(null); setSelectedAddons(null); setSelectedLinkedVenues([]); setSelectedGroupRows(null)
    load()
  }

  async function unlinkVenueLink(venueEventId) {
    if (unlinkingAddon) return
    if (!(await appConfirm('Unlink this Venue contract? It goes back to showing its own separate balance, plates and statement.'))) return
    setUnlinkingAddon(true)
    var res = await supabase.rpc('fn_unlink_venue_contract', { p_event_id: venueEventId })
    setUnlinkingAddon(false)
    if (res.error) { alert('Unlink failed: ' + res.error.message); return }
    setSelected(null); setSelectedAddons(null); setSelectedLinkedVenues([]); setSelectedGroupRows(null)
    load()
  }

  function toggleMergeSelect(id) {
    setMergeSelectIds(function (prev) {
      return prev.indexOf(id) !== -1 ? prev.filter(function (x) { return x !== id }) : prev.concat([id])
    })
  }

  // Earliest date across EACH contract's own pool, not just whichever single
  // function row happened to be rows[0] -- the list sorts a multi-function
  // group's rows newest-first, so rows[0] is routinely that contract's LAST
  // date, not its first.
  function earliestDate(rows) {
    // Same live-rows-preferred rule as the card render's own `rows` var --
    // lms_cancelled_at also marks a resync-replaced duplicate under the same
    // contract_no+department, so a live, still-current contract loaded
    // alongside its own stale duplicate (showCancelled on) must not have
    // that duplicate's date sneak into this, which fn_link_venue_contracts'
    // own min(function_date) ... AND lms_cancelled_at IS NULL already
    // excludes server-side -- this keeps the two in agreement.
    var liveRows = rows.filter(function (r) { return !r._cancelled })
    var dates = (liveRows.length > 0 ? liveRows : rows).map(function (r) { return r.function_date }).filter(Boolean).sort()
    return dates[0] || null
  }

  // Picked from the list's own checkboxes. Three shapes share this button:
  //  - a tentative (no LMS contract yet) + one or more real contracts ->
  //    fn_merge_events per tentative (Events.jsx's existing "Merge into a
  //    real LMS event" path, just triggered from here too) -- moves every
  //    real operational record (ledger, requisitions, manpower,
  //    challans...) onto a single picked anchor. Irreversible.
  //  - exactly two real Venue contracts, no Decor/Entertainment, no
  //    tentative -> fn_link_venue_contracts -- a second real booking for the
  //    same deal (e.g. a Sagan at one venue + a Wedding at another, same
  //    weekend), not an add-on.
  //  - one real Venue/Decor/Entertainment contract as anchor + one or more
  //    other real Decor/Entertainment contracts, none tentative ->
  //    fn_link_addon_contract per add-on -- no history moves, reversible
  //    (Unlink). The anchor does NOT have to be a Venue contract: outdoor
  //    work routinely has only Decor/Entertainment contracts and no Venue
  //    contract at all, and those still need one combined balance -- so
  //    when nothing Venue is selected, the earliest-dated Decor/
  //    Entertainment contract stands in as the anchor instead.
  // The last two shapes can combine with the first in one action (anchor +
  // other add-ons + tentative placeholders, all merged together).
  async function submitMergeSelected(selGroups) {
    if (merging) return
    var tentativeGroups = selGroups.filter(function (g) { return g.rows[0].is_tentative })
    var realGroups = selGroups.filter(function (g) { return !g.rows[0].is_tentative })
    var venueGroups = realGroups.filter(function (g) { return g.rows[0].department === 'Venue' })
    var addonGroups = realGroups.filter(function (g) { return g.rows[0].department === 'Decor' || g.rows[0].department === 'Entertainment' })
    var otherGroups = realGroups.filter(function (g) { return g.rows[0].department !== 'Venue' && g.rows[0].department !== 'Decor' && g.rows[0].department !== 'Entertainment' })

    if (realGroups.length === 0) {
      alert('Select at least one real, already-synced contract as the merge target, plus one or more tentative placeholders to merge into it.')
      return
    }

    // Exactly one real contract selected, any department (Catering
    // included), plus one or more tentative placeholders -- plain
    // fn_merge_events, no add-on linking involved, so the Venue/Decor/
    // Entertainment restriction further down doesn't apply here: a
    // tentative can merge into any real contract.
    if (realGroups.length === 1) {
      if (tentativeGroups.length === 0) {
        alert('Select at least one more contract or tentative placeholder to merge with this one.')
        return
      }
      var soleTarget = realGroups[0].rows[0]
      if (realGroups[0].rows.every(function (r) { return r._cancelled })) {
        alert('This contract is cancelled in LMS -- pick a live contract as the merge target instead.')
        return
      }
      if (!(await appConfirm('Merge ' + tentativeGroups.length + ' tentative placeholder' + (tentativeGroups.length === 1 ? '' : 's') + ' into "' + (soleTarget.event_name || soleTarget.client_name || ('#' + soleTarget.contract_no)) + '"? This moves all of its collections/ledger history onto the target and cannot be undone.'))) return
      setMerging(true)
      var soleErrors = []
      for (var si = 0; si < tentativeGroups.length; si++) {
        var soleSrc = tentativeGroups[si].rows[0]
        var soleRes = await supabase.rpc('fn_merge_events', { p_tentative_id: soleSrc.id, p_target_id: soleTarget.id })
        if (soleRes.error) soleErrors.push((soleSrc.event_name || soleSrc.client_name || 'Tentative #' + soleSrc.id) + ': ' + soleRes.error.message)
      }
      setMerging(false)
      setMergeSelectIds([])
      if (soleErrors.length > 0) alert('Some contracts could not be merged:\n' + soleErrors.join('\n'))
      load()
      return
    }

    // Two OR MORE separate real Venue contracts for the same deal -- a
    // different case from the anchor+add-ons path below, so it's checked
    // first. realGroups.length === venueGroups.length (not just
    // venueGroups.length >= 2) so a Venue+Venue+Catering (or any other
    // third non-Venue department) selection falls through to the ordinary
    // error below instead of silently merging the Venues and ignoring the
    // rest.
    if (venueGroups.length >= 2 && addonGroups.length === 0 && otherGroups.length === 0 && tentativeGroups.length === 0 && realGroups.length === venueGroups.length) {
      // A fully-cancelled contract (showCancelled toggle) always folds into
      // the live one, regardless of date -- the whole point of linking it
      // is usually that LMS cancelled the wrong one and a corrected
      // contract replaced it, which can easily land on an earlier or later
      // date than the mistake it's replacing. The RPC itself enforces this
      // same rule pool-wide; this just keeps the confirm text and primary
      // pick from saying the opposite of what will actually happen.
      var liveVenueGroups = venueGroups.filter(function (g) { return !g.rows.every(function (r) { return r._cancelled }) })
      if (liveVenueGroups.length === 0) {
        alert('Every selected Venue contract is cancelled in LMS -- nothing live to link them into.')
        return
      }
      var venueContractNos = venueGroups.map(function (g) { return g.rows[0].contract_no }).filter(Boolean)
      var trueDates = await trueEarliestVenueDates(venueContractNos)
      var dated = liveVenueGroups.map(function (g) {
        var cno = g.rows[0].contract_no
        return { group: g, date: (cno && trueDates[cno]) || earliestDate(g.rows) }
      })
      if (dated.some(function (d) { return !d.date })) {
        alert('Every live Venue contract needs a function date before it can be linked.')
        return
      }
      dated.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0) })
      if (dated.length > 1 && dated[0].date === dated[1].date) {
        // fn_link_venue_contracts itself refuses to link two contracts that
        // share the exact same function date, under any call order -- there
        // is no merge sequence that works around this; the only real fix is
        // correcting one of the two contracts' function dates in LMS first.
        alert('Two of the selected Venue contracts share the same function date (' + formatDate(dated[0].date) + ') -- contracts with identical function dates can never be linked to each other, in any order. Correct one of their function dates in LMS first, then try the merge again.')
        return
      }
      var primaryVenueGroup = dated[0].group
      var primary = primaryVenueGroup.rows[0]
      var secondaryGroups = venueGroups.filter(function (g) { return g.key !== primaryVenueGroup.key })
      var secondaryList = secondaryGroups.map(function (g) { return '#' + g.rows[0].contract_no }).join(', ')
      // fn_link_venue_contracts makes the same pool-wide comparison
      // server-side and is the one that actually decides/enforces it; this
      // is only a pre-check so the confirm dialog itself doesn't say the
      // wrong thing.
      if (!(await appConfirm('Merge ' + secondaryList + ' into #' + primary.contract_no + ' (' + formatDate(dated[0].date) + ')? #' + primary.contract_no + ' becomes primary -- their balance, plates and collections all pool together, nothing is destroyed, and each can be unlinked again later.'))) return
      setMerging(true)
      var vErrors = []
      for (var vi = 0; vi < secondaryGroups.length; vi++) {
        var secondary = secondaryGroups[vi].rows[0]
        var vRes = await supabase.rpc('fn_link_venue_contracts', { p_event_id_a: primary.id, p_event_id_b: secondary.id })
        if (vRes.error) vErrors.push('#' + secondary.contract_no + ': ' + vRes.error.message)
      }
      setMerging(false)
      setMergeSelectIds([])
      if (vErrors.length > 0) alert('Some contracts could not be merged:\n' + vErrors.join('\n'))
      load()
      return
    }

    if (otherGroups.length > 0) {
      alert('Only Venue, Decor and Entertainment contracts (plus tentative placeholders) can be merged here — drop any other selected contract and try again.')
      return
    }

    // Pick the anchor: the one Venue contract if there's one in the
    // selection, otherwise a Decor/Entertainment contract stands in (no
    // Venue contract exists at all for pure outdoor work) -- preferring one
    // that's ALREADY an anchor for other add-ons (g.addons non-empty, from
    // the consolidation pass above) over the earliest-dated one, since
    // fn_link_addon_contract now refuses to link an already-an-anchor
    // contract as someone ELSE's add-on (that would make it a chain) --
    // picking the earliest date alone could pick a plain add-on over an
    // existing anchor also in the selection and fail that link instead of
    // just leaving it as it already was. A fully-cancelled contract (the
    // showCancelled toggle) never becomes the anchor, ahead of either of
    // those two preferences -- it's always the thing being folded in, since
    // the whole reason to merge it is to move its collections onto a LIVE
    // replacement.
    function isFullyCancelled(g) { return g.rows.length > 0 && g.rows.every(function (r) { return r._cancelled }) }
    var anchorGroup, otherAddonGroups
    if (venueGroups.length === 1) {
      if (isFullyCancelled(venueGroups[0])) {
        alert('The selected Venue contract is cancelled in LMS -- it can only be folded INTO a live contract, not serve as the anchor itself. Select the live Venue contract to merge into instead.')
        return
      }
      anchorGroup = venueGroups[0]
      otherAddonGroups = addonGroups
    } else if (venueGroups.length === 0 && addonGroups.length >= 1) {
      function isAlreadyAnchor(g) {
        return !!(g.addons && (((g.addons.Decor || []).length > 0) || ((g.addons.Entertainment || []).length > 0)))
      }
      var sortedAddons = addonGroups.slice().sort(function (a, b) {
        var aCancelled = isFullyCancelled(a), bCancelled = isFullyCancelled(b)
        if (aCancelled !== bCancelled) return aCancelled ? 1 : -1
        var aAnchor = isAlreadyAnchor(a), bAnchor = isAlreadyAnchor(b)
        if (aAnchor !== bAnchor) return aAnchor ? -1 : 1
        var da = earliestDate(a.rows), db = earliestDate(b.rows)
        if (!da) return 1
        if (!db) return -1
        return da < db ? -1 : (da > db ? 1 : 0)
      })
      anchorGroup = sortedAddons[0]
      otherAddonGroups = sortedAddons.slice(1)
      // The cancellation tiebreak above only orders cancelled behind live --
      // if every selected Decor/Entertainment contract is cancelled, there's
      // no live one to push ahead of it, and anchorGroup would silently be
      // cancelled too. A tentative placeholder merged into it via
      // fn_merge_events below is irreversible, so this must hard-stop
      // instead of proceeding onto a dead contract.
      if (isFullyCancelled(anchorGroup)) {
        alert('Every selected Decor/Entertainment contract is cancelled in LMS -- select the live, corrected contract to merge into as well.')
        return
      }
    } else {
      alert('Select at most one Venue contract as the anchor, plus any Decor/Entertainment contracts and tentative placeholders to merge into it.')
      return
    }
    if (otherAddonGroups.length === 0 && tentativeGroups.length === 0) {
      alert('Select at least one more contract — a Decor/Entertainment add-on, or a tentative placeholder — to merge into the anchor contract.')
      return
    }

    var anchor = anchorGroup.rows[0]
    var confirmParts = []
    if (otherAddonGroups.length > 0) confirmParts.push(otherAddonGroups.length + ' contract' + (otherAddonGroups.length === 1 ? '' : 's'))
    if (tentativeGroups.length > 0) confirmParts.push(tentativeGroups.length + ' tentative placeholder' + (tentativeGroups.length === 1 ? '' : 's'))
    var confirmMsg = 'Merge ' + confirmParts.join(' and ') + ' into ' + anchor.department + ' contract #' + anchor.contract_no + '?'
    if (otherAddonGroups.length > 0) confirmMsg += ' Balances fold into one consolidated Balance box for those — no history moves, and each can be unlinked again later.'
    if (tentativeGroups.length > 0) confirmMsg += ' The tentative placeholder' + (tentativeGroups.length === 1 ? '' : 's') + ' move' + (tentativeGroups.length === 1 ? 's' : '') + ' all its collections/ledger history onto the anchor and cannot be undone.'
    if (!(await appConfirm(confirmMsg))) return

    setMerging(true)
    var errors = []
    for (var i = 0; i < otherAddonGroups.length; i++) {
      var addon = otherAddonGroups[i].rows[0]
      var res = await supabase.rpc('fn_link_addon_contract', { p_addon_event_id: addon.id, p_venue_event_id: anchor.id })
      if (res.error) errors.push('#' + addon.contract_no + ': ' + res.error.message)
    }
    for (var ti = 0; ti < tentativeGroups.length; ti++) {
      var src = tentativeGroups[ti].rows[0]
      var tRes = await supabase.rpc('fn_merge_events', { p_tentative_id: src.id, p_target_id: anchor.id })
      if (tRes.error) errors.push((src.event_name || src.client_name || 'Tentative #' + src.id) + ': ' + tRes.error.message)
    }
    setMerging(false)
    setMergeSelectIds([])
    if (errors.length > 0) alert('Some contracts could not be merged:\n' + errors.join('\n'))
    load()
  }

  var visible = hasEventDeptFilter
    ? contracts.filter(function (c) { return userEventDeptNames.includes(c.department) })
    : contracts

  var venueNames = [...new Set(contracts.map(function (c) { return c.venue_name }).filter(Boolean))]
  var salesNames = [...new Set(contracts.map(function (c) { return salespersonOf(c) }).filter(Boolean))].sort()
  var sessionNames = [...new Set(contracts.map(function (c) { return c.session }).filter(Boolean))].sort()

  var searchLower = search.toLowerCase()
  var fyBounds = fyFilter ? fyRange(Number(fyFilter)) : null
  // Row-level filter predicate -- applied per-row AFTER grouping/folding
  // below, not here. Filtering rows before grouping used to mean a
  // multi-function contract (e.g. a Wedding on the 9th + a Haldi on the 8th,
  // same contract_no) lost whichever sibling function fell outside the
  // active date/search/etc filters: plate/financial pooling already
  // re-queries fresh regardless (see poolIdsFor), but the card's own `rows`
  // -- and anything reading it, like the printed statement's own
  // "FUNCTIONS (N)" table -- silently lost that sibling (confirmed live:
  // filtering to one date of a two-function contract left only 1 function
  // on the card and in the print, instead of both).
  function rowMatchesFilters(c) {
    var matchSearch = !search ||
      (c.client_name || '').toLowerCase().indexOf(searchLower) !== -1 ||
      (c.event_name || '').toLowerCase().indexOf(searchLower) !== -1 ||
      (c.contact_person || '').toLowerCase().indexOf(searchLower) !== -1 ||
      (c.contact_number || '').indexOf(search) !== -1 ||
      (c.contract_no || '').indexOf(search) !== -1 ||
      (c.venue_name || '').toLowerCase().indexOf(searchLower) !== -1
    var matchVenue = !venueFilter || c.venue_name === venueFilter
    var matchDept = !deptFilter || c.department === deptFilter
    var matchVenueType = !venueTypeFilter || c.contract_type === (venueTypeFilter === 'outdoor' ? 'O' : 'I')
    var matchSales = !salesFilter || salespersonOf(c) === salesFilter
    var matchSession = !sessionFilter || c.session === sessionFilter
    var matchTentative = !tentativeFilter || (tentativeFilter === 'yes' ? !!c.is_tentative : !c.is_tentative)
    var cDate = (c.function_date || c.contract_date || '').slice(0, 10)
    var matchDate = (!dateFrom || !cDate || cDate >= dateFrom) && (!dateTo || !cDate || cDate <= dateTo) &&
      (!fyBounds || !cDate || (cDate >= fyBounds.from && cDate <= fyBounds.to))
    return matchSearch && matchVenue && matchDept && matchVenueType && matchSales && matchSession && matchTentative && matchDate
  }

  // Checked across every row folded into this card (own sibling functions,
  // any Decor/Entertainment add-ons, any linked Venue) -- same "any row
  // matches" rule rowMatchesFilters already uses below (see allRowsOf). A
  // not-entered add-on folded under an already-entered Venue used to vanish
  // entirely under "Not entered" (its parent card's own rows read as
  // entered, so the whole card dropped out, and the add-on never got a
  // top-level card of its own) -- confirmed live via a SQL count that matched
  // the folding logic exactly (~566 of ~1362 not-entered rows were hidden
  // this way). Now any unentered row anywhere in the family keeps the card
  // in the list.
  function rowMatchesEntered(c) {
    return !enteredFilter || (enteredFilter === 'yes' ? !!c.tally_entered_by : !c.tally_entered_by)
  }

  // One group per contract (contract_no + department) rather than one row
  // per function — a multi-function contract (Lunch, Dinner, Sagan, all
  // under the same contract_no) used to show as N separate full-width
  // cards. A row with no contract_no yet (tentative, no LMS contract) is
  // its own singleton group, keyed by id so it never merges with anything.
  // Built from every visible row (not a filtered subset) so a group always
  // carries ALL of a contract's sibling functions no matter which filters
  // are active -- filters decide whether the card shows at all (below,
  // after add-on folding), never which of its own rows it keeps.
  function groupKeyOf(c) { return c.contract_no ? ((c.department || '') + '|' + c.contract_no) : ('single-' + c.id) }
  var groupsMap = {}
  var groupOrder = []
  visible.forEach(function (c) {
    var k = groupKeyOf(c)
    if (!groupsMap[k]) { groupsMap[k] = []; groupOrder.push(k) }
    groupsMap[k].push(c)
  })
  var groups = groupOrder.map(function (k) { return { key: k, rows: groupsMap[k] } })

  // Fold a matching Decor and/or Entertainment contract into its Venue
  // contract as an add-on, rather than showing all 3 as separate top-level
  // rows for the same guest+function. Each department numbers its own
  // contracts independently (no shared contract_no to join on), so the only
  // reliable cross-department link is the guest and the venue themselves;
  // function_date must also fall among the Venue group's own dates, so an
  // unrelated earlier or later booking for the same repeat guest at the
  // same venue never gets folded in by mistake.
  function clientVenueKey(c) { return (c.client_name || '').trim().toLowerCase() + '|' + (c.venue_name || '').trim().toLowerCase() }
  var venueGroupsByKey = {}
  var venueGroupsByContractKey = {}
  // Every real (non-tentative, contract_no-bearing) group, any department --
  // used only to resolve a MANUAL add-on link (fn_link_addon_contract). The
  // anchor side of that link no longer has to be a Venue contract: outdoor
  // work routinely has only Decor/Entertainment contracts and no Venue
  // contract at all, and ContractList's own merge UI now lets one of those
  // stand in as the anchor instead (see submitMergeSelected). The automatic
  // guest+venue+date match just below stays Venue-only -- it has no "venue"
  // to match against otherwise.
  var anchorGroupsByContractKey = {}
  groups.forEach(function (g) {
    if (!g.rows[0].contract_no) return
    anchorGroupsByContractKey[g.rows[0].department + '|' + g.rows[0].contract_no] = g
    // Tentative (no contract_no yet) excluded: EventLedger's own pooling
    // for a tentative primary never looks at extraEventIds at all (there's
    // no real contract to anchor a cross-department pool on), so a
    // tentative card that still picked up add-ons would show a combined
    // Balance box up top that "Show financials" then can't reproduce.
    if (g.rows[0].department !== 'Venue') return
    var k = clientVenueKey(g.rows[0])
    if (!venueGroupsByKey[k]) venueGroupsByKey[k] = []
    venueGroupsByKey[k].push(g)
    venueGroupsByContractKey[g.rows[0].department + '|' + g.rows[0].contract_no] = g
  })
  var consumedKeys = {}
  groups.forEach(function (g) {
    var dept = g.rows[0].department
    if (dept !== 'Decor' && dept !== 'Entertainment') return
    // A manual link (see fn_link_addon_contract, for when the automatic
    // guest+venue+date match below misses) always wins when it points at a
    // group that's actually in view -- explicit beats implicit, and it has
    // to work even for a guest/venue name the automatic match would never
    // have matched in the first place.
    var manualTarget = g.rows[0].manual_addon_contract_no
      ? anchorGroupsByContractKey[(g.rows[0].manual_addon_department || 'Venue') + '|' + g.rows[0].manual_addon_contract_no]
      : null
    var matched = manualTarget
    if (!matched) {
      var candidates = venueGroupsByKey[clientVenueKey(g.rows[0])]
      if (candidates && candidates.length > 0) {
        var venueDates = {}
        matched = candidates.find(function (vg) {
          vg.rows.forEach(function (r) { if (r.function_date) venueDates[r.function_date] = true })
          return g.rows.some(function (r) { return !r.function_date || venueDates[r.function_date] })
        })
      }
    }
    // Guard a bad/hand-edited self-link (a contract manually "linked" to
    // its own contract_no+department) from folding a group into itself.
    if (!matched || matched.key === g.key) return
    if (!matched.addons) matched.addons = { Decor: [], Entertainment: [] }
    matched.addons[dept].push(g)
    consumedKeys[g.key] = true
  })
  // Every OTHER, separate Venue contract manually linked to this one (see
  // fn_link_venue_contracts) -- each a real booking in its own right, not an
  // add-on, so they get their own key (linkedVenues, an array -- a primary
  // can take any number of secondaries) rather than joining the
  // Decor/Entertainment addons bucket above. Always manual (there's no
  // automatic guest+venue+date match here the way there is for add-ons --
  // two Venue contracts for the same deal are often two different venues
  // entirely, so client+venue can never match).
  groups.forEach(function (g) {
    if (g.rows[0].department !== 'Venue' || consumedKeys[g.key]) return
    var linkNo = g.rows[0].manual_venue_link_contract_no
    if (!linkNo) return
    var primaryGroup = venueGroupsByContractKey['Venue|' + linkNo]
    // A primary can now take any number of secondaries (fn_link_venue_
    // contracts' own one-secondary-per-primary cap was removed) -- so no
    // "already has one" guard here anymore, every matching secondary folds
    // in.
    if (!primaryGroup || primaryGroup.key === g.key || consumedKeys[primaryGroup.key]) return
    // A chain (C linked to B, B linked to A) rather than a flat star --
    // the RPC itself refuses to create this, but if a chain ever existed
    // (bad/hand-edited data) folding B into A here, before this loop also
    // reaches C, would leave C reachable only through B.linkedVenues, which
    // nothing renders -- so C would vanish instead of just showing as its
    // own group. Skipping it here means it stays visible as its own
    // top-level card instead, rather than disappearing silently.
    if (g.linkedVenues && g.linkedVenues.length > 0) return
    primaryGroup.linkedVenues = (primaryGroup.linkedVenues || []).concat([g])
    // The secondary's OWN Decor/Entertainment add-ons (automatic match or
    // their own manual link) would otherwise vanish entirely -- folded
    // away here, but with nothing left to show them -- so they're carried
    // over onto the primary's own addons bucket, the same one every
    // balance/collections/print consolidation already reads.
    if (g.addons) {
      if (!primaryGroup.addons) primaryGroup.addons = { Decor: [], Entertainment: [] }
      primaryGroup.addons.Decor = (primaryGroup.addons.Decor || []).concat(g.addons.Decor || [])
      primaryGroup.addons.Entertainment = (primaryGroup.addons.Entertainment || []).concat(g.addons.Entertainment || [])
    }
    consumedKeys[g.key] = true
  })
  groups = groups.filter(function (g) { return !consumedKeys[g.key] })

  // A fully-cancelled contract loaded ONLY by the always-on linked-cancelled
  // query above (never by the user's own showCancelled toggle) is meant to
  // be invisible unless it actually folded into a live anchor just above --
  // the toggle being off means "don't show cancelled contracts," and this
  // query was never meant to add a browsable card of its own, only feed the
  // fold. Without this, a link whose live side fell outside the date floor
  // (or wasn't otherwise loaded) would surface its cancelled secondary as a
  // standalone top-level card even with the filter reading "Hide cancelled".
  if (!showCancelled) {
    groups = groups.filter(function (g) { return !(g.rows.length > 0 && g.rows.every(function (r) { return r._cancelled })) })
  }

  // Filters narrow which CONTRACTS show, checked across every row folded
  // into this card (its own sibling functions, any Decor/Entertainment
  // add-ons, any linked Venue) -- a card shows if ANY of them matches, and
  // once shown it still carries every one of its own sibling functions
  // (see groupKeyOf above), not just whichever one happened to match.
  // A resynced contract keeps its old row in g.rows under the same
  // contract_no+department, marked _cancelled rather than removed (see the
  // isCancelled/liveRows split below) -- so without this, a stale duplicate's
  // own (possibly null/stale) tally_entered_by could satisfy a department +
  // entered-state filter all by itself, surfacing a card whose live,
  // currently-displayed row doesn't actually match either. Same live-first,
  // all-as-fallback rule the display computation already uses.
  function liveRowsOf(rows) {
    var live = rows.filter(function (r) { return !r._cancelled })
    return live.length > 0 ? live : rows
  }
  function allRowsOf(g) {
    var out = liveRowsOf(g.rows)
    if (g.addons) {
      ;(g.addons.Decor || []).forEach(function (ag) { out = out.concat(liveRowsOf(ag.rows)) })
      ;(g.addons.Entertainment || []).forEach(function (ag) { out = out.concat(liveRowsOf(ag.rows)) })
    }
    ;(g.linkedVenues || []).forEach(function (lv) { out = out.concat(liveRowsOf(lv.rows)) })
    return out
  }
  // Both checks must hold on the SAME row -- checking them as two
  // independent .some() calls let a Decor-department row satisfy the
  // department filter while an unrelated folded-in Entertainment add-on
  // (different department) satisfied "not entered", surfacing an already-
  // entered Decor card under a Department=Decor + Not-entered filter.
  function rowMatchesBoth(r) { return rowMatchesFilters(r) && rowMatchesEntered(r) }
  groups = groups.filter(function (g) { return allRowsOf(g).some(rowMatchesBoth) })

  // Upcoming first: a card's own earliest live date (same dateStart the card
  // itself goes on to display) decides its spot. Today or later sorts ahead
  // of anything earlier, soonest-upcoming first; once into the past, most
  // recently-passed first -- a plain descending sort would instead lead with
  // whichever date is furthest in the future, pushing a function happening
  // tomorrow below one six months out.
  var todayStr = new Date().toISOString().slice(0, 10)
  function groupSortDate(g) {
    var live = g.rows.filter(function (r) { return !r._cancelled })
    var rows = live.length > 0 ? live : g.rows
    var dates = rows.map(function (r) { return r.function_date || r.contract_date }).filter(Boolean).sort()
    return dates[0] || ''
  }
  groups.sort(function (a, b) {
    var da = groupSortDate(a), db = groupSortDate(b)
    var aUp = da >= todayStr, bUp = db >= todayStr
    if (aUp !== bUp) return aUp ? -1 : 1
    return aUp ? (da < db ? -1 : da > db ? 1 : 0) : (da < db ? 1 : da > db ? -1 : 0)
  })

  var totalPages = Math.ceil(groups.length / perPage)
  var pagedGroups = groups.slice((page - 1) * perPage, page * perPage)
  var groupsToShow = filterId ? (pinnedContract ? [{ key: 'pinned', rows: [pinnedContract] }] : []) : pagedGroups

  // "Contract Details" export -- every group currently matching the active
  // filters (groups, before the page slice above), one row per card exactly
  // as the list itself shows it: a Decor/Entertainment contract already
  // folded into its Venue card as an add-on (see the fold above) stays
  // folded into that same row here, rather than re-exploding into a
  // separate line.
  //
  // Deal figures use the same LMS half-value correction
  // (lms_full_value/total_amount_paise/net_amount_paise) the detail view's
  // own package breakdown and printed statement already apply (see
  // addonPkgTax/mergedMoneyTrue further down in this file) -- NOT the raw
  // columns as LMS entered them, which read half the real deal on about
  // half of all contracts. The Venue/Menu/Decor/Entertainment columns are
  // LMS's own informational split of a Venue contract's single total (they
  // don't sum to Total Deal on their own -- decor/entertainment money that
  // arrived as its own linked contract is folded into Total Deal directly,
  // not through these fields); a standalone Decor/Entertainment contract's
  // own total lands in its own column instead.
  //
  // Received cash/bank and Pending use fetchContractBalancesBatch (Ops-only,
  // one call for every contract in the export) topped up with ONE bulk LMS
  // call (fetchLmsCollectedBulkMap -- groups LMS's whole payment history by
  // contract_no+department server-side) instead of a live per-contract LMS
  // call, so a full, LMS-reconciled Received/Pending is possible for every
  // row without one edge-function round trip per contract. Function Add-ons
  // (ad hoc extra charges on a single event, separate from the Decor/
  // Entertainment department contracts above) ARE folded into Total Deal and
  // Pending here too (see exportContractDetails' own addonsOpsPaise) -- a
  // bulk pool of event_addons, same one-call-for-everything shape as the
  // balance figures above.
  function scaleOf(row) { return row.lms_full_value ? 1 : 2 }
  function packageOf(row) {
    var fromTotal = Number(row.total_amount_paise || 0) > 0
    var raw = fromTotal ? Number(row.total_amount_paise || 0) : Number(row.net_amount_paise || 0)
    return { pkg: raw * scaleOf(row), tax: fromTotal ? Number(row.tax_amount_paise || 0) : 0 }
  }
  // Every row folded cross-department into this group (same shape the
  // listBalances effect's own linkedRowsOf uses, below) -- a group with any
  // of these has real agreed/collected money sitting on THOSE contracts too,
  // so its Received/Pending needs to pool THOSE contracts' own balances in
  // too, not just this group's own contract_no+department (see
  // exportContractDetails' own sumGroupBalance, and listBalances'
  // consolidatedGroups for the on-screen equivalent).
  function linkedRowsOf(g) {
    var out = []
    ;((g.addons && g.addons.Decor) || []).forEach(function (ag) { out.push(ag.rows[0]) })
    ;((g.addons && g.addons.Entertainment) || []).forEach(function (ag) { out.push(ag.rows[0]) })
    ;(g.linkedVenues || []).forEach(function (lv) { out.push(lv.rows[0]) })
    return out
  }
  async function exportContractDetails() {
    setExportingDetails(true)
    try {
      // Every contract row referenced by any group -- its own primary plus
      // any folded Decor/Entertainment add-on or linked Venue sibling --
      // deduped by id, so fetchContractBalancesBatch can read all of them in
      // ONE call instead of one fetchConsolidatedContractBalance per group
      // (which itself meant one live LMS call per pooled contract).
      var allRowsById = {}
      // Every contract number touched by any group or its linked add-ons/
      // Venue sibling -- for a fresh pool of every FUNCTION under each of
      // those contracts (own contract_no+department), not just the rows
      // currently loaded into `groups`, since a session/date filter can
      // legitimately hide a sibling function row from those (same reasoning
      // the on-screen list's own listBalances effect already follows for
      // Function Add-ons).
      var allAddonNos = []
      function addAddonNo(no) { if (no && allAddonNos.indexOf(no) === -1) allAddonNos.push(no) }
      groups.forEach(function (g) {
        allRowsById[g.rows[0].id] = g.rows[0]
        addAddonNo(g.rows[0].contract_no)
        linkedRowsOf(g).forEach(function (r) { allRowsById[r.id] = r; addAddonNo(r.contract_no) })
      })
      var allRows = Object.keys(allRowsById).map(function (id) { return allRowsById[id] })
      // fetchAll (not a plain select) for both of these -- the export covers
      // every filtered group with no date floor, so either `.in()` list can
      // span far more than PostgREST's default 1000-row page, which would
      // otherwise truncate silently and undercount Function Add-ons with
      // nothing looking wrong.
      var fetched = await Promise.all([
        fetchContractBalancesBatch(allRows),
        fetchLmsCollectedBulkMap(),
        allAddonNos.length === 0 ? Promise.resolve([])
          : fetchAll(supabase.from('events').select('id, contract_no, department').in('contract_no', allAddonNos).is('merged_into_id', null)),
      ])
      var opsBalances = fetched[0]
      var lmsResult = fetched[1]
      var lmsOk = !!lmsResult && Number(lmsResult.raw_count || 0) > 0
      var lmsMap = lmsResult ? lmsResult.map : null
      var balByRowId = {}
      allRows.forEach(function (r, i) { balByRowId[r.id] = opsBalances[i] })

      // Function Add-ons (Ops app's own event_addons, tagged to one function
      // each) pooled across every function under the whole deal.
      var addonPoolByKey = {}
      ;(fetched[2] || []).forEach(function (e) {
        var key = e.contract_no + '|' + e.department
        if (!addonPoolByKey[key]) addonPoolByKey[key] = []
        addonPoolByKey[key].push(e.id)
      })
      function poolIdsOf(r) {
        var key = r.contract_no + '|' + r.department
        return (r.contract_no && addonPoolByKey[key] && addonPoolByKey[key].length > 0) ? addonPoolByKey[key] : [r.id]
      }
      // A row's own addons_json residual is only reliable when it's truly
      // the only function on its contract -- checked against this fresh
      // pool (every function LMS itself has for that contract_no+department),
      // not g.rows/g.linkedVenues[].rows, which only hold whatever the current
      // session/date/cancelled filters happened to load (confirmed live:
      // with "From" set, an earlier sibling function goes unloaded, g.rows
      // drops to 1, and the gate would otherwise wave the sibling's entire
      // package through as a fake "Add-on").
      function singleFunctionPool(r) {
        if (!r.contract_no) return true
        var ids = addonPoolByKey[r.contract_no + '|' + r.department]
        return !ids || ids.length <= 1
      }
      var addonEventIds = []
      groups.forEach(function (g) {
        poolIdsOf(g.rows[0]).concat([].concat.apply([], linkedRowsOf(g).map(poolIdsOf))).forEach(function (id) {
          if (addonEventIds.indexOf(id) === -1) addonEventIds.push(id)
        })
      })
      var opsAddonRows = addonEventIds.length === 0 ? []
        : await fetchAll(supabase.from('event_addons').select('event_id, amount_paise').in('event_id', addonEventIds).is('deleted_at', null))
      var opsAddonTotalByEventId = {}
      opsAddonRows.forEach(function (r) {
        opsAddonTotalByEventId[r.event_id] = (opsAddonTotalByEventId[r.event_id] || 0) + Number(r.amount_paise || 0)
      })

      // Plates actually served (Issued/Returned/Actual) -- a catering-
      // headcount concept, so only Venue/Catering contracts carry a real
      // total_plates; a plain Decor/Entertainment primary gets nothing here
      // UNLESS it has a linked Venue sibling folded in, same gate + fold the
      // on-screen "Plates used" figures already use (PLATES_USED_CACHE effect
      // and the detail panel's own platesUsed effect, above). One bulk
      // computePlateSummary call across every such event id in the export,
      // not one per group.
      function plateIdsFor(g) {
        var ids = []
        var a0 = g.rows[0]
        if (a0.department === 'Venue' || a0.department === 'Catering') {
          poolIdsOf(a0).forEach(function (id) { if (ids.indexOf(id) === -1) ids.push(id) })
        }
        ;(g.linkedVenues || []).forEach(function (lv) {
          poolIdsOf(lv.rows[0]).forEach(function (id) { if (ids.indexOf(id) === -1) ids.push(id) })
        })
        return ids
      }
      var plateEventIds = []
      groups.forEach(function (g) {
        plateIdsFor(g).forEach(function (id) { if (plateEventIds.indexOf(id) === -1) plateEventIds.push(id) })
      })
      var plateSummary = plateEventIds.length === 0 ? null : await computePlateSummary(plateEventIds)

      // LMS folded in and settled per contract (same granularity as the
      // on-screen list/detail view's fetchConsolidatedContractBalance --
      // reconcileOneContract per contract, pending figures summed afterward
      // by sumBalances), not pooled-then-settled-once, so a surplus on one
      // linked contract can't quietly paper over a shortfall on another the
      // way the screen itself never lets it.
      allRows.forEach(function (r) {
        var bal = balByRowId[r.id]
        if (!bal) return
        var lms = lmsBulkLookup(lmsMap, r.contract_no, r.department)
        if (lms) {
          bal.collected_cash_paise = Number(bal.collected_cash_paise || 0) + Number(lms.cash_paise || 0)
          bal.collected_bank_paise = Number(bal.collected_bank_paise || 0) + Number(lms.bank_paise || 0)
        }
        var p = settleAcrossChannels(bal.agreed_cash_paise, bal.collected_cash_paise, bal.agreed_bank_paise, bal.collected_bank_paise, bal.tax_amount_paise)
        bal.pending_cash_paise = p.pending_cash_paise
        bal.pending_bank_paise = p.pending_bank_paise
        bal.pending_tax_paise = p.pending_tax_paise
      })

      var SUM_KEYS = ['agreed_cash_paise', 'agreed_bank_paise', 'tax_amount_paise', 'collected_cash_paise', 'collected_bank_paise', 'pending_cash_paise', 'pending_bank_paise', 'pending_tax_paise']
      function sumGroupBalance(g) {
        // The group's own primary must itself be readable -- an add-on's
        // money alone is never shown as if it were the whole group's balance
        // (same refusal the on-screen list's own baseEntry check makes).
        if (!balByRowId[g.rows[0].id]) return null
        var members = [g.rows[0]].concat(linkedRowsOf(g))
        var out = {}
        SUM_KEYS.forEach(function (k) { out[k] = 0 })
        members.forEach(function (r) {
          var bal = balByRowId[r.id]
          if (!bal) return
          SUM_KEYS.forEach(function (k) { out[k] += Number(bal[k] || 0) })
        })
        return out
      }

      var rows = groups.map(function (g) {
        var a = g.rows[0]
        var linkedRows = [].concat.apply([], (g.linkedVenues || []).map(function (lv) { return lv.rows }))
        var allFnRows = g.rows.concat(linkedRows)

        var dates = allFnRows.map(function (r) { return r.function_date }).filter(Boolean).sort()
        var functionDate = dates.length === 0 ? null : (dates[0] === dates[dates.length - 1] ? dates[0] : dates[0] + ' – ' + dates[dates.length - 1])

        var venueLabel = a.venue_name ? (venueMap[a.venue_name] ? (venueMap[a.venue_name] + ' — ' + a.venue_name) : a.venue_name) : ''
        var locs = []
        allFnRows.forEach(function (r) { if (r.location && locs.indexOf(r.location) === -1) locs.push(r.location) })
        var subVenueLabel = locs.join(', ')

        var pax = null
        allFnRows.forEach(function (r) {
          var p = r.pax != null ? r.pax : (r.total_plates != null && r.complementary_plates != null ? r.total_plates - r.complementary_plates : null)
          if (p != null) pax = (pax || 0) + p
        })

        var venuePaise = 0, menuPaise = 0, decorPaise = 0, entPaise = 0, decorAddonPaise = 0, entAddonPaise = 0, taxTotal = 0, totalDeal = 0
        var own = packageOf(a)
        totalDeal += own.pkg
        taxTotal += own.tax
        if (a.department === 'Venue') {
          // menu_rate_paise is a PER-PLATE rate (LMS's fiscd_menu_rate), not
          // an amount -- venue_menu_paise is the actual combined venue+menu
          // deal value and is what belongs in a money column here.
          venuePaise += a.venue_rental_paise != null ? a.venue_rental_paise * scaleOf(a) : 0
          menuPaise += a.venue_menu_paise != null ? a.venue_menu_paise * scaleOf(a) : 0
          decorPaise += a.decor_amount_paise > 0 ? a.decor_amount_paise * scaleOf(a) : 0
          entPaise += a.entertainment_amount_paise > 0 ? a.entertainment_amount_paise * scaleOf(a) : 0
        } else if (a.department === 'Decor') {
          decorPaise += own.pkg
        } else if (a.department === 'Entertainment') {
          entPaise += own.pkg
        }
        // Kept apart from the Deal -- Decor/Entertainment split above (that's
        // the package's own internal LMS split, or a plain Decor/Entertainment
        // contract's own package) -- these are a SEPARATE add-on contract's
        // money, its own Total Deal already folds in below either way.
        var hasDecorAddon = !!(g.addons && g.addons.Decor && g.addons.Decor.length > 0)
        var hasEntAddon = !!(g.addons && g.addons.Entertainment && g.addons.Entertainment.length > 0)
        ;['Decor', 'Entertainment'].forEach(function (dept) {
          ((g.addons && g.addons[dept]) || []).forEach(function (ag) {
            var p = packageOf(ag.rows[0])
            if (dept === 'Decor') decorAddonPaise += p.pkg; else entAddonPaise += p.pkg
            totalDeal += p.pkg
            taxTotal += p.tax
          })
        })
        ;(g.linkedVenues || []).forEach(function (lv) {
          var lp = packageOf(lv.rows[0])
          venuePaise += lp.pkg
          totalDeal += lp.pkg
          taxTotal += lp.tax
        })

        // Function Add-ons -- Ops app's own event_addons (pooled across
        // every function under the whole deal, see above) are a real
        // surcharge on top of the package, so they're folded into Total Deal
        // and into Pending/Status like any other due amount. LMS's own
        // itemized Add-ons residual (addons_json) is NOT folded in again --
        // it's a component already netted out of `total_amount_paise` itself
        // server-side (see sync-events' addonsTotalP), so it's already
        // inside `own.pkg`/`lp.pkg` above; adding it again here would double
        // it. It's shown in the Add-ons column purely for visibility, gated
        // to a genuinely single-function contract (see singleFunctionPool's
        // own comment for why a multi-function one can't trust this residual
        // at all -- it's really the SIBLING's entire package).
        var addonsOpsPaise = 0
        poolIdsOf(a).concat([].concat.apply([], linkedRowsOf(g).map(poolIdsOf))).forEach(function (id) {
          addonsOpsPaise += opsAddonTotalByEventId[id] || 0
        })
        var addonsLmsPaise = 0
        if (singleFunctionPool(a) && Array.isArray(a.addons_json)) {
          addonsLmsPaise += a.addons_json.reduce(function (s, it) { return s + (Number(it.amount_paise) || 0) }, 0) * scaleOf(a)
        }
        ;(g.linkedVenues || []).forEach(function (linkedVenue) {
          var lv = linkedVenue.rows[0]
          if (singleFunctionPool(lv) && Array.isArray(lv.addons_json)) {
            addonsLmsPaise += lv.addons_json.reduce(function (s, it) { return s + (Number(it.amount_paise) || 0) }, 0) * scaleOf(lv)
          }
        })
        totalDeal += addonsOpsPaise
        totalDeal += taxTotal

        var plateIds = plateIdsFor(g)
        var issuedPlates = null, returnedPlates = null, actualPlates = null
        if (plateIds.length > 0 && plateSummary && plateSummary.byEvent) {
          issuedPlates = 0; returnedPlates = 0; actualPlates = 0
          plateIds.forEach(function (id) {
            var be = plateSummary.byEvent[id]
            if (!be) return
            issuedPlates += be.issued || 0
            returnedPlates += be.balance || 0
            actualPlates += be.actual || 0
          })
        }

        var bal = sumGroupBalance(g)
        var cashPaise = bal ? Number(bal.collected_cash_paise || 0) * 10 : null
        var bankPaise = bal ? Number(bal.collected_bank_paise || 0) : null
        var totalReceiving = bal ? cashPaise + bankPaise : null
        var pendingLabel = '—', pendingPaise = null
        if (bal) {
          var rec = reconcileFunctionAddons(bal, addonsOpsPaise)
          if (rec.settled) {
            pendingLabel = rec.surplusPaise > 0 ? 'Surplus' : 'Settled'
            pendingPaise = rec.surplusPaise > 0 ? -rec.surplusPaise : 0
          } else {
            pendingLabel = 'Due'
            pendingPaise = rec.totalPendingPaise
          }
        }

        return {
          functionDate: functionDate, clientName: a.client_name || a.event_name || '', guestContact: a.contact_number || '',
          venue: venueLabel, subVenue: subVenueLabel,
          // A tentative contract has no LMS created_user_name/created_by_lms_id
          // yet for salespersonOf's own chain to resolve, so it falls back to
          // whoever in Ambria Ops actually created the tentative placeholder.
          salesPerson: salespersonOf(a) || (a.is_tentative ? (enteredNames[a.tentative_created_by] || '') : ''), pax: pax,
          issuedPlates: issuedPlates, returnedPlates: returnedPlates, actualPlates: actualPlates,
          menuPackage: a.catering || '', session: a.session || '',
          totalDeal: totalDeal, venueAmt: venuePaise, menuAmt: menuPaise, addons: addonsOpsPaise + addonsLmsPaise,
          decorAmt: decorPaise, decorAddonAmt: hasDecorAddon ? decorAddonPaise : null,
          entAmt: entPaise, entAddonAmt: hasEntAddon ? entAddonPaise : null,
          cash: cashPaise, bank: bankPaise, totalReceiving: totalReceiving, pending: pendingPaise, pendingLabel: pendingLabel,
          contractNo: a.contract_no || '', department: a.department || '',
          // Real contract's own LMS-synced date ("Contracted", same field
          // the on-screen card shows) -- falls back to when a still-
          // tentative placeholder (no LMS contract yet) was itself created,
          // same precedence the card's own "Contracted"/"Created" labels use.
          contractCreatedOn: (a.contract_date || a.tentative_created_at || '').toString().slice(0, 10) || null,
          __tentative: g.rows.some(function (r) { return r.is_tentative }),
        }
      })
      var blob = await buildContractDetailsXlsx(rows)
      await deliverContractExportFile(blob, 'Contract_Details_' + new Date().toISOString().slice(0, 10) + '.xlsx')
      // LMS unreachable, or it answered with nothing at all for a ~2-year
      // window -- either way every row above fell back to Ambria Ops' own
      // money only, silently, unless this says so.
      if (!lmsOk) alert('Note: LMS could not be reached, so Received/Pending above reflect Ambria Ops\u2019 own records only -- not the full LMS-reconciled figure.')
    } catch (e) { alert('Export failed: ' + e.message) }
    setExportingDetails(false)
  }

  // "Add-on List" export -- just the Venue cards that actually have a
  // Decor and/or Entertainment add-on folded into them (same fold as above);
  // a plain Venue contract with no add-on at all is left out, since this
  // list exists specifically to review add-ons, not every contract.
  async function exportAddonList() {
    setExportingAddons(true)
    try {
      var withAddons = groups.filter(function (g) {
        return g.addons && (((g.addons.Decor || []).length > 0) || ((g.addons.Entertainment || []).length > 0))
      })
      function addonsFor(g, dept) {
        var list = (g.addons && g.addons[dept]) || []
        var nos = [], amt = 0, sp = []
        list.forEach(function (ag) {
          var ar = ag.rows[0]
          if (ar.contract_no && nos.indexOf(ar.contract_no) === -1) nos.push(ar.contract_no)
          amt += packageOf(ar).pkg
          var s = salespersonOf(ar)
          if (s && sp.indexOf(s) === -1) sp.push(s)
        })
        return { nos: nos.join(', '), amt: amt, sp: sp.join(', ') }
      }
      var rows = withAddons.map(function (g) {
        var a = g.rows[0]
        var dates = g.rows.map(function (r) { return r.function_date }).filter(Boolean).sort()
        var functionDate = dates.length === 0 ? null : (dates[0] === dates[dates.length - 1] ? dates[0] : dates[0] + ' – ' + dates[dates.length - 1])
        var venueLabel = a.venue_name ? (venueMap[a.venue_name] ? (venueMap[a.venue_name] + ' — ' + a.venue_name) : a.venue_name) : ''
        var locs = []
        g.rows.forEach(function (r) { if (r.location && locs.indexOf(r.location) === -1) locs.push(r.location) })
        var subVenueLabel = locs.join(', ')
        var decor = addonsFor(g, 'Decor')
        var ent = addonsFor(g, 'Entertainment')
        return {
          functionDate: functionDate, clientName: a.client_name || a.event_name || '', guestContact: a.contact_number || '',
          venue: venueLabel, subVenue: subVenueLabel,
          salesPerson: salespersonOf(a) || '',
          decorContractNo: decor.nos, decorAmt: decor.amt || null, decorSalesPerson: decor.sp,
          entContractNo: ent.nos, entAmt: ent.amt || null, entSalesPerson: ent.sp,
          contractCreatedOn: (a.contract_date || a.tentative_created_at || '').toString().slice(0, 10) || null,
        }
      })
      var blob = await buildAddonListXlsx(rows)
      await deliverContractExportFile(blob, 'Addon_List_' + new Date().toISOString().slice(0, 10) + '.xlsx')
    } catch (e) { alert('Export failed: ' + e.message) }
    setExportingAddons(false)
  }

  var listBalanceIdsKey = groupsToShow.map(function (g) { return g.rows[0].id }).join(',')
  useEffect(function () {
    if (!isAdmin || groupsToShow.length === 0) { setListBalances({}); setListBalancesLoading(false); return }
    var cancelled = false
    setListBalancesLoading(true)
    setLmsChecking({})

    // A row with its own linked Decor/Entertainment add-on contract or a
    // linked Venue sibling has real agreed/collected money (and possibly its
    // own Function Add-ons) sitting on THAT contract, not this one -- known
    // synchronously from groupsToShow, no async dependency.
    function linkedRowsOf(g) {
      var out = []
      ;((g.addons && g.addons.Decor) || []).forEach(function (ag) { out.push(ag.rows[0]) })
      ;((g.addons && g.addons.Entertainment) || []).forEach(function (ag) { out.push(ag.rows[0]) })
      ;(g.linkedVenues || []).forEach(function (lv) { out.push(lv.rows[0]) })
      return out
    }
    var consolidatedGroups = groupsToShow.filter(function (g) { return linkedRowsOf(g).length > 0 })

    // the pool lookup only needs the contract numbers -- start it now, beside
    // the balance batch, instead of after it. Includes every consolidated
    // row's linked contract numbers too, so the Function Add-ons pool below
    // can see those contracts' own functions, not just the base's.
    var earlyNos = []
    function addNo(no) { if (no && earlyNos.indexOf(no) === -1) earlyNos.push(no) }
    groupsToShow.forEach(function (g) { addNo(g.rows[0].contract_no) })
    consolidatedGroups.forEach(function (g) { linkedRowsOf(g).forEach(function (r) { addNo(r.contract_no) }) })
    var poolEarly = earlyNos.length === 0 ? Promise.resolve({ data: [] })
      : supabase.from('events').select('id, contract_no, department').in('contract_no', earlyNos).is('merged_into_id', null)
    fetchContractBalancesBatch(groupsToShow.map(function (g) {
      var p = g.rows[0]
      return { id: p.id, contract_no: p.contract_no, department: p.department }
    })).then(function (results) {
      if (cancelled) return
      var next = {}
      results.forEach(function (b, i) { if (b) next[groupsToShow[i].rows[0].id] = b })

      // Function Add-ons attach to one of this same contract_no+department
      // pool's own event_ids (fetchContractBalancesBatch pools the exact
      // same set server-side) -- without this, the list's own Balance
      // column disagreed with the detail view's Settled badge the moment a
      // Function Add-on (surcharge or discount) existed: confirmed live,
      // contract #00713 showed "Rs.24,400 adv" here while its own detail
      // view correctly read Settled, the advance having exactly paid down
      // a Rs.24,400 Function Add-on due that this column never knew about.
      // The pool must be re-fetched from events, not read off g.rows -- a
      // session/date filter can legitimately hide one sibling function row
      // of a multi-function contract from g.rows while fetchContractBalancesBatch
      // still pools that sibling's money server-side, which would otherwise
      // silently miss that sibling's own Function Add-ons too.
      return poolEarly.then(function (poolRes) {
        if (cancelled) return
        var poolByKey = {}
        ;(poolRes.data || []).forEach(function (e) {
          var key = e.contract_no + '|' + e.department
          if (!poolByKey[key]) poolByKey[key] = []
          poolByKey[key].push(e.id)
        })
        var poolIdsByPrimary = {}
        var addonPoolIds = []
        groupsToShow.forEach(function (g) {
          var p = g.rows[0]
          var key = p.contract_no + '|' + p.department
          var ids = (p.contract_no && poolByKey[key] && poolByKey[key].length > 0) ? poolByKey[key] : [p.id]
          // A consolidated row also pools its linked add-on/Venue contract's
          // own functions here -- the detail view's own Function Add-ons
          // fetch already pools base + every add-on + linked Venue (see its
          // effect), so a Function Add-on tagged to the LINKED contract
          // (not the base) would otherwise be counted there but missed
          // here, or a discount on the linked contract wouldn't net against
          // this row's own due -- the exact list-vs-detail mismatch this fix
          // exists to close, just one layer further in.
          linkedRowsOf(g).forEach(function (r) {
            var rk = r.contract_no + '|' + r.department
            if (r.contract_no && poolByKey[rk]) ids = ids.concat(poolByKey[rk])
          })
          poolIdsByPrimary[p.id] = ids
          ids.forEach(function (id) { if (addonPoolIds.indexOf(id) === -1) addonPoolIds.push(id) })
        })
        var addonsReady = addonPoolIds.length === 0 ? Promise.resolve({ data: [] })
          : supabase.from('event_addons').select('event_id, amount_paise').in('event_id', addonPoolIds).is('deleted_at', null)
        return addonsReady.then(function (addonRes) {
        if (cancelled) return
        var addonTotalByEventId = {}
        ;(addonRes.data || []).forEach(function (a) {
          addonTotalByEventId[a.event_id] = (addonTotalByEventId[a.event_id] || 0) + Number(a.amount_paise || 0)
        })
        // Kept in its own map, independent of whether the Ops-only batch
        // above could read this row (next[id] may be missing) -- a row the
        // batch failed on still needs its real Function Add-ons total once
        // its consolidated balance (below) lands, not a silent 0 that could
        // read Settled while an add-on is genuinely still due.
        var functionAddonsTotalByPrimaryId = {}
        groupsToShow.forEach(function (g) {
          var id = g.rows[0].id
          var total = 0
          ;(poolIdsByPrimary[id] || [id]).forEach(function (eid) { total += addonTotalByEventId[eid] || 0 })
          functionAddonsTotalByPrimaryId[id] = total
          if (next[id]) next[id].functionAddonsTotalPaise = total
        })
        // Settled/due rows from the cheap Ops-only batch paint right away --
        // each consolidated row below is patched in as its own call lands,
        // not held back waiting on the slowest one of them.
        setListBalances(Object.assign({}, next))

        // fetchContractBalancesBatch above only ever reads this row's own
        // contract_no+department pool, so a genuine surplus sitting on a
        // linked add-on/Venue contract (which the detail view's liveBalance
        // DOES pool in, via fetchConsolidatedContractBalance) could never
        // pay down this row's own Function Add-on here. Confirmed live,
        // contract #00540 (HALDI): the list showed Rs.18,000 due on its
        // Genset Function Add-on while the detail view, pooling the linked
        // Decor Add-on contract's own collections, correctly read Settled.
        // Only the (typically few) rows that actually have an add-on/linked
        // contract pay for this extra round trip.
        var consolidatedOkIds = {}
        var consolidatedReady = consolidatedGroups.length === 0 ? Promise.resolve() : Promise.all(consolidatedGroups.map(function (g) {
          var base = g.rows[0]
          var primaries = [base].concat(linkedRowsOf(g))
          return fetchConsolidatedContractBalance(primaries).then(function (r) {
            if (cancelled || !r || !r.total) return
            // Only apply -- and only treat this row as "LMS already folded
            // in" below -- once the BASE contract's own balance actually
            // resolved inside the consolidated call. Otherwise a base-side
            // read failure (base still genuinely unreadable, add-ons fine)
            // would silently replace this row with an add-on-only total
            // that was never really this contract's own balance, and would
            // also skip it from the LMS fallback below with nothing to show
            // for it. Matched by `id` (always unique), not department+
            // contract_no (both null on an unlinked/tentative row would
            // otherwise match each other).
            var baseEntry = (r.byContract || []).find(function (c) { return c.id === base.id })
            if (!baseEntry) return
            var prevAddons = functionAddonsTotalByPrimaryId[base.id] || 0
            next[base.id] = Object.assign({}, r.total, { functionAddonsTotalPaise: prevAddons })
            consolidatedOkIds[base.id] = true
            setListBalances(function (prev) { var row = {}; row[base.id] = next[base.id]; return Object.assign({}, prev, row) })
          }).catch(function () { /* network/LMS hiccup on this one row -- it just keeps its Ops-only batch figure, same as before this fix existed */ })
        }))

        return consolidatedReady.then(function () {
        if (cancelled) return

        // fetchContractBalancesBatch is Ambria Ops' own money only (see its own
        // comment) -- a contract collected straight through LMS instead showed
        // "due" here while its own detail view (which does pull LMS) correctly
        // said Settled. Fetching LMS for the whole visible page would be slow
        // (one live edge-function call per contract), so it's only done for
        // rows this batch itself says still have something due -- a contract
        // already Settled can only stay Settled with MORE money counted in.
        // Excludes consolidatedOkIds -- fetchConsolidatedContractBalance
        // already folds LMS's own payment history in per contract (see
        // loadContractPool), so running finishWithLms on one of those too
        // would add the same LMS money on top a second time.
        var dueGroups = groupsToShow.filter(function (g) {
          if (consolidatedOkIds[g.rows[0].id]) return false
          var b = next[g.rows[0].id]
          var d = b && reconciledDueDisplay(b, b.functionAddonsTotalPaise)
          return d && !d.settled
        })
        if (dueGroups.length === 0) { setListBalances(next); setListBalancesLoading(false); return }
        // Settled rows are final already (more money can only keep them
        // Settled) -- show them now instead of making every row wait on the
        // slowest LMS call. Due rows keep their spinner until their own LMS
        // answer is in.
        // Due rows show Ops' own figure right away too, marked as still
        // checking LMS; each is corrected the moment its LMS answer lands.
        var checking = {}
        dueGroups.forEach(function (g) { checking[g.rows[0].id] = true })
        setListBalances(Object.assign({}, next))
        setLmsChecking(checking)
        finishWithLms(dueGroups, next)
        })
        })
      })
    }).catch(function () {
      if (cancelled) return
      setListBalancesLoading(false)
    })
    function finishWithLms(dueGroups, next) {
      // each due row is painted the moment its own LMS answer lands
      function paint(id) {
        if (cancelled || !next[id]) return
        var row = {}; row[id] = next[id]
        setListBalances(function (prev) { return Object.assign({}, prev, row) })
        setLmsChecking(function (prev) { var c = Object.assign({}, prev); delete c[id]; return c })
      }
      Promise.all(dueGroups.map(function (g) {
        var p = g.rows[0]
        return cachedLmsCollected(p.contract_no, p.department).then(function (lms) {
          var r = { id: p.id, lms: lms }
          applyLms(r)
          paint(p.id)
          return r
        })
      })).then(function () {
        if (cancelled) return
        setLmsChecking({})
        setListBalancesLoading(false)
      }).catch(function () {
        if (cancelled) return
        setListBalances(next)
        setLmsChecking({})
        setListBalancesLoading(false)
      })
      function applyLms(r) {
          if (!r.lms) return
          var b = next[r.id]
          if (!b) return
          var collCash = Number(b.collected_cash_paise || 0) + Number(r.lms.cash || 0)
          var collBank = Number(b.collected_bank_paise || 0) + Number(r.lms.bank || 0)
          var pending = settleAcrossChannels(Number(b.agreed_cash_paise || 0), collCash, Number(b.agreed_bank_paise || 0), collBank, Number(b.tax_amount_paise || 0))
          next[r.id] = Object.assign({}, b, {
            collected_cash_paise: collCash,
            collected_bank_paise: collBank,
            pending_cash_paise: pending.pending_cash_paise,
            pending_bank_paise: pending.pending_bank_paise,
            pending_tax_paise: pending.pending_tax_paise,
          })
      }
    }
    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listBalanceIdsKey, isAdmin])

  // 'Plates used' for every Venue / Catering contract on this page, worked out
  // in one batch in the background (pool rows -> one plate summary, summed per
  // contract from its per-event breakdown), so opening a contract finds the
  // figure already there instead of three more round trips.
  useEffect(function () {
    var want = groupsToShow.map(function (g) { return g.rows[0] }).filter(function (p0) {
      return p0.contract_no && (p0.department === 'Venue' || p0.department === 'Catering') && PLATES_USED_CACHE[p0.department + '|' + p0.contract_no] == null
    })
    if (want.length === 0) return
    var cancelled = false
    var nos = want.map(function (p0) { return p0.contract_no }).filter(function (v, i, a) { return a.indexOf(v) === i })
    supabase.from('events').select('id, contract_no, department').in('contract_no', nos).is('merged_into_id', null)
      .then(function (res) {
        if (cancelled || res.error) return
        var idsByKey = {}
        ;(res.data || []).forEach(function (e) {
          var k = e.department + '|' + e.contract_no
          ;(idsByKey[k] = idsByKey[k] || []).push(e.id)
        })
        var allIds = []
        want.forEach(function (p0) {
          var k = p0.department + '|' + p0.contract_no
          if (!idsByKey[k]) idsByKey[k] = [p0.id]
          idsByKey[k].forEach(function (id) { if (allIds.indexOf(id) === -1) allIds.push(id) })
        })
        return computePlateSummary(allIds).then(function (summary) {
          if (cancelled || !summary || !summary.byEvent) return
          want.forEach(function (p0) {
            var k = p0.department + '|' + p0.contract_no
            var total = 0
            idsByKey[k].forEach(function (id) { total += summary.byEvent[id] ? summary.byEvent[id].actual : 0 })
            PLATES_USED_CACHE[k] = total
          })
        })
      })
      .catch(function () {})
    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listBalanceIdsKey])

  if (loading) {
    return <p className="text-slate-500 text-[13px] text-center py-10">Loading contracts…</p>
  }

  return (
    <div className="space-y-4">
      {filterId && (
        <div className="flex items-center justify-between gap-3 p-3 bg-indigo-50 border border-indigo-200 rounded-lg">
          <p className="text-sm font-semibold text-indigo-900">Showing 1 contract from your notification</p>
          <button type="button" onClick={function () { setFilterId(null) }}
            className="shrink-0 text-xs font-bold text-indigo-600 hover:text-indigo-800">
            Clear — view all
          </button>
        </div>
      )}

      {/* Toolbar: search, a single Filters button holding every dropdown
          plus the date range, page size at its end, the count under it. Six
          "All ..." selects spread across the row said nothing useful most of
          the time — the button now says how many are actually narrowed. */}
      {!filterId && (function () {
        // Newest-first: 1 upcoming FY, the current one (marked), then the 3
        // before it -- current is the default, so it's what a fresh page load
        // is actually scoped to even before anyone opens Filters.
        var curFy = currentFyStartYear()
        var FY_OPTIONS = [['', 'All financial years']].concat(
          [curFy + 1, curFy, curFy - 1, curFy - 2, curFy - 3].map(function (y) {
            return [String(y), fyLabel(y) + (y === curFy ? ' (current)' : '')]
          })
        )
        var FILTER_DROPDOWNS = [
          [fyFilter, setFyFilter, 'calendar', 'Financial year', FY_OPTIONS],
          [venueFilter, setVenueFilter, 'mapPin', 'Venue', [['', 'All venues']].concat(venueNames.map(function (v) { return [v, venueMap[v] ? (venueMap[v] + ' — ' + v) : v] }))],
          [deptFilter, setDeptFilter, 'tag', 'Department', [['', 'All depts']].concat(departments.map(function (d) {
            // The "Department" master record (id 23) covers several sub-departments
            // (Allied, Entertainment, Tech, Tender, ...) — renaming it to
            // "Entertainment" in the masters screen would be wrong, since it isn't
            // exclusively that. But every Entertainment-department contract is
            // stamped with the literal string "Entertainment" on events.department
            // by sync-events, with no master record of its own to filter by — so
            // this one option is relabelled (and its filter value swapped to
            // match) here only, scoped to this dropdown, leaving the master as is.
            var label = d.name === 'Department' ? 'Entertainment' : d.name
            return [label, label]
          }))],
          [enteredFilter, setEnteredFilter, 'checkCircle', 'Entered in Tally', [['', 'Entered: all'], ['yes', 'Entered'], ['no', 'Not entered']]],
          [venueTypeFilter, setVenueTypeFilter, 'building', 'Indoor or outdoor', [['', 'Indoor & outdoor'], ['indoor', 'Indoor'], ['outdoor', 'Outdoor']]],
          [salesFilter, setSalesFilter, 'user', 'Sales person', [['', 'All sales']].concat(salesNames.map(function (s) { return [s, s] }))],
          [sessionFilter, setSessionFilter, 'clock', 'Session', [['', 'All sessions']].concat(sessionNames.map(function (s) { return [s, s] }))],
          [tentativeFilter, setTentativeFilter, 'alert', 'Tentative', [['', 'Tentative: all'], ['yes', 'Tentative only'], ['no', 'Confirmed only']]],
          // Separate from every other dropdown here -- picking this re-runs
          // load() with an extra raw-events query (see above) rather than
          // just re-filtering what's already loaded.
          [showCancelled ? 'show' : '', function (v) { setShowCancelled(v === 'show') }, 'alert', 'Cancelled contracts', [['', 'Hide cancelled'], ['show', 'Show cancelled too']]],
        ]
        var filterCount = [fyFilter, venueFilter, deptFilter, enteredFilter, venueTypeFilter, salesFilter, sessionFilter, tentativeFilter, dateFrom, dateTo].filter(Boolean).length + (showCancelled ? 1 : 0)
        function clearAll() {
          setSearch(''); setFyFilter(''); setVenueFilter(''); setDeptFilter(''); setEnteredFilter(''); setVenueTypeFilter('')
          setSalesFilter(''); setSessionFilter(''); setTentativeFilter(''); setShowCancelled(false); setDateFrom(''); setDateTo(''); setPage(1)
        }
        return (
      <div className="bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.05)] p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* phone: search on its own row, Filters + page size side by side under it */}
          <div className="relative basis-full sm:basis-auto sm:flex-1 min-w-0 sm:min-w-[220px]">
            <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={search}
              onChange={function (e) { setSearch(e.target.value); setPage(1) }}
              placeholder="Search client, event, contract, venue…"
              className={CTL + ' w-full pl-9 pr-3 placeholder:text-slate-400'}
              style={{ fontSize: '16px' }} />
          </div>
          <button type="button" onClick={function () { setFiltersOpen(!filtersOpen) }} aria-expanded={filtersOpen}
            className={'relative flex-1 sm:flex-none justify-center h-10 px-3.5 rounded-xl border text-[13px] font-bold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ' +
              (filtersOpen || filterCount > 0 ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50')}>
            <Icon name="filter" size={14} />Filters
            {filterCount > 0 && (
              <span data-notranslate className="px-1.5 rounded-md bg-indigo-600 text-white text-[11px] tabular-nums">{filterCount}</span>
            )}
          </button>
          {canExportContractDetails && (
          <button type="button" onClick={exportContractDetails} disabled={exportingDetails || loading || groups.length === 0}
            title="Export every contract matching the active filters, one row per card"
            className="flex-1 sm:flex-none justify-center h-10 px-3.5 rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-700 text-[13px] font-bold inline-flex items-center gap-1.5 whitespace-nowrap hover:bg-emerald-100 disabled:opacity-50 transition-colors">
            <Icon name="download" size={14} />
            {exportingDetails ? 'Exporting…' : 'Export Contract Details'}
          </button>
          )}
          {canExportAddonList && (
          <button type="button" onClick={exportAddonList} disabled={exportingAddons || loading || groups.length === 0}
            title="Export every Venue contract that has a Decor and/or Entertainment add-on folded into it"
            className="flex-1 sm:flex-none justify-center h-10 px-3.5 rounded-xl border border-purple-200 bg-purple-50 text-purple-700 text-[13px] font-bold inline-flex items-center gap-1.5 whitespace-nowrap hover:bg-purple-100 disabled:opacity-50 transition-colors">
            <Icon name="download" size={14} />
            {exportingAddons ? 'Exporting…' : 'Export Add-on List'}
          </button>
          )}
          <span className="relative flex-1 sm:flex-none sm:ml-auto">
            <SmartSelect value={perPage}
              onChange={function (e) { setPerPage(Number(e.target.value)); setPage(1) }}
              aria-label="Per page"
              className={CTL + ' w-full pl-3 pr-8 appearance-none font-semibold'}>
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
            </SmartSelect>
            <Icon name="chevronDown" size={14} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          </span>
        </div>

        {filtersOpen && (
          // each filter labelled, the ones in use lit up; the date range one
          // tidy field instead of two boxes in a box
          <div className="rounded-xl sm:rounded-2xl border border-slate-200 bg-gradient-to-b from-slate-50 to-white p-2.5 sm:p-4 grid grid-cols-2 gap-x-2 gap-y-2 sm:gap-x-3 sm:gap-y-3.5 lg:grid-cols-4">
            {FILTER_DROPDOWNS.map(function (f) {
              var on = !!f[0]
              return (
                <label key={f[3]} className="flex flex-col gap-1 sm:gap-1.5 min-w-0">
                  <span className="text-[10px] sm:text-[11px] font-extrabold uppercase tracking-[0.08em] text-slate-500 truncate">{f[3]}</span>
                  <span className="relative">
                    <Icon name={f[2]} size={14} className={'hidden sm:block absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none ' + (on ? 'text-indigo-600' : 'text-slate-400')} />
                    <SmartSelect value={f[0]} onChange={function (e) { f[1](e.target.value); setPage(1) }} aria-label={f[3]}
                      className={CTL + ' w-full !h-9 sm:!h-10 !rounded-lg sm:!rounded-xl !text-[12.5px] sm:!text-[13.5px] pl-2.5 sm:pl-9 pr-7 sm:pr-8 appearance-none font-semibold transition-colors ' +
                        (on ? 'bg-indigo-50 border-indigo-300 text-indigo-800' : 'bg-white text-slate-700 hover:border-slate-300')}>
                      {f[4].map(function (o) { return <option key={o[0]} value={o[0]}>{o[1]}</option> })}
                    </SmartSelect>
                    <Icon name="chevronDown" size={14} className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                  </span>
                </label>
              )
            })}
            <div className="flex flex-col gap-1 sm:gap-1.5 min-w-0 col-span-2 lg:col-span-1">
              <span className="text-[10px] sm:text-[11px] font-extrabold uppercase tracking-[0.08em] text-slate-500">Function date</span>
              <div className={'flex items-center h-9 sm:h-10 pl-1.5 sm:pl-2 pr-1 rounded-lg sm:rounded-xl border transition-colors ' + (dateFrom || dateTo ? 'bg-indigo-50 border-indigo-300' : 'bg-white border-slate-200 hover:border-slate-300')}>
                <div className="flex-1 min-w-0">
                  <EventDatePicker value={dateFrom} placeholder="From" collapsible includePast plain neutral triggerStyle={DATE_TRIGGER}
                    onChange={function (v) { setDateFrom(v); setPage(1) }} />
                </div>
                <Icon name="arrowRight" size={13} className="shrink-0 text-slate-400" />
                <div className="flex-1 min-w-0">
                  <EventDatePicker value={dateTo} placeholder="To" collapsible includePast plain neutral triggerStyle={DATE_TRIGGER}
                    onChange={function (v) { setDateTo(v); setPage(1) }} />
                </div>
                {(dateFrom || dateTo) && (
                  <button type="button" onClick={function () { setDateFrom(''); setDateTo(''); setPage(1) }}
                    aria-label="Clear dates"
                    className="shrink-0 w-7 h-7 rounded-lg inline-flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-white">
                    <Icon name="close" size={13} />
                  </button>
                )}
              </div>
            </div>
            {filterCount > 0 && (
              <div className="col-span-2 lg:col-span-4 flex items-center justify-between gap-3 pt-2 sm:pt-3 border-t border-slate-200">
                <span className="text-[12.5px] font-semibold text-slate-500">
                  <b className="text-indigo-700">{filterCount}</b> filter{filterCount === 1 ? '' : 's'} applied
                </span>
                <button type="button" onClick={clearAll}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12.5px] font-bold text-red-600 bg-red-50 hover:bg-red-100 transition-colors">
                  <Icon name="close" size={13} />Clear filters
                </button>
              </div>
            )}
          </div>
        )}

        <div className="flex items-center gap-1.5 px-0.5 text-[12.5px] text-slate-500">
          <span className="h-6 px-2 rounded-md bg-slate-100 inline-flex items-center"><b className="text-slate-800 tabular-nums">{groups.length}</b>&nbsp;contract{groups.length === 1 ? '' : 's'}</span>
          {(filterCount > 0 || search) && (
            <button type="button" onClick={clearAll}
              className="h-6 px-2 rounded-md font-bold text-indigo-600 hover:bg-indigo-50">Reset</button>
          )}
          {canLinkAddon && mergeSelectIds.length > 0 && (
            <>
              <span className="h-6 px-2 rounded-md bg-indigo-50 text-indigo-700 font-semibold inline-flex items-center">{mergeSelectIds.length} selected</span>
              <button type="button" disabled={mergeSelectIds.length < 2 || merging}
                onClick={function () {
                  var selGroups = groupsToShow.filter(function (g) { return mergeSelectIds.indexOf(g.rows[0].id) !== -1 })
                  submitMergeSelected(selGroups)
                }}
                className="h-6 px-2.5 rounded-md font-bold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed">
                {merging ? 'Merging…' : 'Merge selected'}
              </button>
              <button type="button" onClick={function () { setMergeSelectIds([]) }}
                className="h-6 px-2 rounded-md font-semibold text-slate-500 hover:bg-slate-100">Clear selection</button>
            </>
          )}
        </div>
      </div>
        )
      })()}

      {filterId && pinnedLoading && (
        <p className="text-slate-500 text-[13px] text-center py-8">Loading contract…</p>
      )}
      {filterId && !pinnedLoading && !pinnedContract && (
        <p className="text-slate-500 text-[13px] text-center py-8">That contract couldn't be found — it may have been merged or removed.</p>
      )}
      {!filterId && groups.length === 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl px-6 py-14 text-center">
          <span className="mx-auto w-12 h-12 rounded-2xl bg-slate-100 text-slate-400 inline-flex items-center justify-center mb-3"><Icon name="fileText" size={22} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No contracts found</p>
          <p className="mt-1 text-[13px] text-slate-500">Try a different search or loosen a filter.</p>
        </div>
      )}

      {/* The contracts: one bordered card per contract, with a gap between
          them — a shared divider between a card's own header row and its
          Pax/rate detail strip read the same as the gap between two
          different contracts, so the list kept reading as one long run
          with no clear edges. A gap and a border per card is unambiguous
          regardless of how heavy the internal divider is. */}
      {groupsToShow.length > 0 && (
        <div className="space-y-2.5">
          <div className={'hidden xl:grid ' + COLS + ' gap-3 pl-5 pr-4 py-2 text-[11px] font-extrabold uppercase tracking-[0.09em] text-slate-500'}>
            <span>Event / Client</span><span>Contract No.</span><span>Event Date</span><span>Venue</span><span>Details</span><span className="text-right">Balance</span><span className="text-right">Status</span>
          </div>
          {groupsToShow.map(function (g) {
            // Every row cancelled in LMS (see the showCancelled fetch above) --
            // computed off the FULL original group before any narrowing below,
            // since a partially-cancelled multi-function contract (one function
            // cancelled, a sibling still live) must NOT get this badge -- the
            // card itself is still a live, active contract.
            var isCancelled = g.rows.length > 0 && g.rows.every(function (r) { return r._cancelled })
            // A row keeps lms_cancelled_at both when LMS genuinely cancels a
            // function AND when a resync simply replaced it with a new row
            // under the same contract_no+department (see contractBalance.js's
            // own note on this) -- the showCancelled fetch pulls both kinds in
            // equally, so a live, still-current contract that was ever
            // resynced would otherwise drag its own old/stale duplicate rows
            // into dates/location/entered-count here. Prefer the live rows for
            // every display computation below; only a fully-cancelled group
            // (isCancelled above) falls back to the full set.
            var liveRows = g.rows.filter(function (r) { return !r._cancelled })
            var rows = liveRows.length > 0 ? liveRows : g.rows
            var c = rows[0]
            var multi = rows.length > 1
            var lb = listBalances[c.id]
            var lbDisplay = isAdmin ? reconciledDueDisplay(lb, lb && lb.functionAddonsTotalPaise) : null
            var liveSettled = !!(lbDisplay && lbDisplay.settled)
            var lbDue = (lbDisplay && !lbDisplay.settled) ? lbDisplay : null
            var dates = rows.map(function (r) { return r.function_date || r.contract_date }).filter(Boolean).sort()
            var dateStart = dates[0], dateEnd = dates[dates.length - 1]
            var isTentative = rows.some(function (r) { return r.is_tentative })
            var uniqueLocations = [...new Set(rows.map(function (r) { return r.location }).filter(Boolean))]
            var enteredCount = rows.filter(function (r) { return r.tally_entered_by }).length
            // Folded-in Decor/Ent contracts (see the consolidation pass
            // above) no longer show as their own top-level row at all, so
            // without this chip they'd be invisible here -- including
            // whether either of them is still waiting to be entered in
            // Tally, which the Venue row's own EnteredMark can't show since
            // it only ever reflects the Venue side.
            var addonRows = g.addons ? [].concat(g.addons.Decor || [], g.addons.Entertainment || []).map(function (ag) { return ag.rows[0] }) : []
            var addonNotEntered = addonRows.filter(function (r) { return !r.tally_entered_by }).length
            return (
              <div key={g.key}
                role="button" tabIndex={0}
                onClick={function () { setSelected(c); setSelectedAddons(g.addons || null); setSelectedLinkedVenues(g.linkedVenues || []); setSelectedGroupRows(rows) }}
                onKeyDown={function (e) { if (e.key === 'Enter') { setSelected(c); setSelectedAddons(g.addons || null); setSelectedLinkedVenues(g.linkedVenues || []); setSelectedGroupRows(rows) } }}
                className={'group relative overflow-hidden bg-white border border-slate-200/80 rounded-2xl pl-4 pr-3 py-3 xl:pl-5 xl:pr-4 xl:py-4 flex flex-wrap gap-x-3 xl:grid ' + COLS + ' xl:gap-3 xl:items-center cursor-pointer ' +
                  'shadow-[0_1px_3px_rgba(15,23,42,0.06),0_6px_18px_rgba(15,23,42,0.06)] transition-[translate,box-shadow,border-color] duration-200 ' +
                  'hover:-translate-y-0.5 hover:border-indigo-200 hover:shadow-[0_4px_10px_rgba(15,23,42,0.08),0_16px_32px_rgba(15,23,42,0.12)] ' +
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ' +
                  "before:content-[''] before:absolute before:left-0 before:top-0 before:bottom-0 before:w-1 " + (DEPT_EDGE[c.department] || 'before:bg-slate-300')}>
                <div className="flex-1 min-w-0 xl:flex xl:items-center xl:gap-3">
                  <span className="hidden xl:inline-flex shrink-0 w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 items-center justify-center group-hover:bg-indigo-100 transition-colors">
                    <Icon name="calendar" size={18} />
                  </span>
                  <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    {canLinkAddon && (c.contract_no || c.is_tentative) && (
                      <input type="checkbox" checked={mergeSelectIds.indexOf(c.id) !== -1}
                        title="Select to merge with another contract"
                        onClick={function (e) { e.stopPropagation() }}
                        onChange={function () { toggleMergeSelect(c.id) }}
                        className="shrink-0 w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                    )}
                    {isTentative && <span className="shrink-0 text-[10.5px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">Tentative</span>}
                    {isCancelled && <span className="shrink-0 text-[10.5px] font-bold uppercase px-1.5 py-0.5 rounded bg-red-100 text-red-700" title="LMS has cancelled this contract -- its collections are untouched and still pool correctly if merged into a live contract">Cancelled</span>}
                    {c.department && <span className={'shrink-0 text-[10.5px] font-bold uppercase px-1.5 py-0.5 rounded ' + (DEPT_BADGE[c.department] || 'bg-slate-100 text-slate-600')}>{c.department}</span>}
                    {addonRows.length > 0 && (
                      <span className={'shrink-0 text-[10.5px] font-bold px-1.5 py-0.5 rounded ' + (addonNotEntered > 0 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600')}
                        title={addonRows.map(function (r) { return r.department + ' #' + r.contract_no + (r.tally_entered_by ? ' — entered' : ' — not entered'); }).join(', ')}>
                        +{addonRows.length} add-on{addonRows.length === 1 ? '' : 's'}{addonNotEntered > 0 ? ' · ' + addonNotEntered + ' not entered' : ''}
                      </span>
                    )}
                    {(g.linkedVenues || []).map(function (lv) {
                      return (
                        <span key={lv.key} className="shrink-0 text-[10.5px] font-bold px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700"
                          title={'Linked Venue contract #' + lv.rows[0].contract_no + ' (' + (lv.rows[0].event_name || '—') + ') — balance, plates and collections pool together'}>
                          linked #{lv.rows[0].contract_no}
                        </span>
                      )
                    })}
                  </div>
                  {/* the department and tags sit above; the client's name gets
                      its own full line and wraps rather than being cut off */}
                  <h3 className={'mt-1.5 xl:mt-1 font-display text-[15px] font-extrabold tracking-[-0.01em] text-slate-900 leading-snug wrap-break-word ' + (multi ? '' : 'group-hover:text-indigo-700')}>
                    {titleCase(c.client_name || '—')}
                  </h3>
                  {multi ? (
                    <p className="mt-1 flex flex-wrap gap-1.5">
                      {rows.map(function (r) {
                        return (
                          <span key={r.id} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 text-[11px] font-semibold text-slate-600">
                            {r.event_name || '—'}{r.session ? ' · ' + r.session : ''}
                          </span>
                        )
                      })}
                    </p>
                  ) : (
                    <p className="text-[12px] xl:text-[13px] font-bold uppercase tracking-[0.02em] text-indigo-700 truncate">{c.event_name || '—'}</p>
                  )}
                  {/* phone: the same facts as the desktop columns, packed into three short lines */}
                  <div className="xl:hidden mt-2 space-y-1 text-[12.5px]">
                    <p className="flex items-center gap-x-1.5 gap-y-0.5 flex-wrap min-w-0">
                      <Icon name="calendar" size={13} className="shrink-0 text-slate-500" />
                      <b className="font-bold text-slate-800 tabular-nums">{multi && dateStart !== dateEnd ? formatDate(dateStart) + ' – ' + formatDate(dateEnd) : formatDate(dateStart || c.contract_date)}</b>
                      {!multi && c.session && <span className="font-semibold text-slate-500">· {c.session}</span>}
                      {multi && <span className="font-semibold text-slate-500">· {rows.length} functions</span>}
                    </p>
                    {(c.venue_name || uniqueLocations.length > 0) && (
                      <p className="flex items-center gap-1.5 min-w-0">
                        <Icon name="mapPin" size={13} className="shrink-0 text-slate-500" />
                        <span className="min-w-0 line-clamp-2">
                          <b className="font-bold text-slate-800">{uniqueLocations.length === 1 ? uniqueLocations[0] : uniqueLocations.length > 1 ? uniqueLocations.length + ' sub-venues' : (c.venue_name ? (venueMap[c.venue_name] ? (venueMap[c.venue_name] + ' — ' + c.venue_name) : c.venue_name) : '')}</b>
                          {uniqueLocations.length > 0 && c.venue_name && (
                            <span className="font-semibold text-slate-500"> · {venueMap[c.venue_name] ? (venueMap[c.venue_name] + ' — ' + c.venue_name) : c.venue_name}</span>
                          )}
                        </span>
                      </p>
                    )}
                    <p className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[11.5px] font-semibold text-slate-500 tabular-nums">
                      {salespersonOf(c) && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-md bg-indigo-50 text-[11px] font-bold text-indigo-700">
                          <Icon name="user" size={11} />{salespersonOf(c)}
                        </span>
                      )}
                      {c.contract_date && dateStart && <span>Contracted {formatDate(c.contract_date)}</span>}
                      {c.is_tentative && c.tentative_created_at && <span>Created {formatDate(c.tentative_created_at)}</span>}
                    </p>
                  </div>
                  </div>
                </div>
                <div className="hidden xl:block min-w-0">
                  <span className="block font-mono text-[13px] font-bold text-slate-800">{c.contract_no ? '#' + c.contract_no : '—'}</span>
                  {salespersonOf(c) && (
                    <span className="mt-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-indigo-50 border border-indigo-100 text-[10.5px] font-bold text-indigo-700 max-w-full">
                      <Icon name="user" size={10} className="shrink-0" /><span className="truncate">{salespersonOf(c)}</span>
                    </span>
                  )}
                </div>
                <div className="hidden xl:block min-w-0">
                  <span className="flex items-center gap-1.5 text-[13px] font-bold text-slate-800 tabular-nums">
                    <Icon name="calendar" size={14} className="shrink-0 text-slate-500" />
                    <span className="truncate">{multi && dateStart !== dateEnd ? formatDate(dateStart) + ' – ' + formatDate(dateEnd) : formatDate(dateStart || c.contract_date)}</span>
                  </span>
                  {c.contract_date && dateStart && (
                    <span className="block mt-1 text-[11.5px] font-semibold text-slate-500 tabular-nums">Contracted {formatDate(c.contract_date)}</span>
                  )}
                  {c.is_tentative && c.tentative_created_at && (
                    <span className="block mt-1 text-[11.5px] font-semibold text-slate-500 tabular-nums">Created {formatDate(c.tentative_created_at)}</span>
                  )}
                </div>
                <div className="hidden xl:block min-w-0">
                  {/* the hall (sub-venue) first, the property under it */}
                  <span className="flex items-center gap-1.5 text-[13px] font-bold text-slate-800">
                    <Icon name="mapPin" size={14} className="shrink-0 text-slate-500" />
                    <span className="truncate">{uniqueLocations.length === 1 ? uniqueLocations[0] : uniqueLocations.length > 1 ? uniqueLocations.length + ' sub-venues' : (c.venue_name ? (venueMap[c.venue_name] ? (venueMap[c.venue_name] + ' — ' + c.venue_name) : c.venue_name) : '—')}</span>
                  </span>
                  {uniqueLocations.length > 0 && c.venue_name && (
                    <span className="block mt-0.5 pl-5 text-[11.5px] font-semibold text-slate-500 truncate">{venueMap[c.venue_name] ? (venueMap[c.venue_name] + ' — ' + c.venue_name) : c.venue_name}</span>
                  )}
                  {!multi && c.session && (
                    <span className="flex items-center gap-1.5 mt-1 pl-5 text-[11.5px] font-semibold text-slate-500">
                      <Icon name="clock" size={11} className="text-slate-400" />{c.session}
                    </span>
                  )}
                </div>
                {/* Details: the Venue contract's Pax / rates, one per line */}
                <div className="hidden xl:block min-w-0 border-l border-slate-200 pl-3">
                  {!multi && c.department === 'Venue' && (c.total_plates || c.menu_rate_paise > 0 || c.venue_rental_paise != null || c.decor_amount_paise > 0 || c.entertainment_amount_paise > 0) ? (
                    <div className="space-y-1 text-[12px] font-semibold text-slate-600">
                      {!!c.total_plates && <p className="flex items-center gap-1.5"><Icon name="users" size={12} className="shrink-0 text-slate-400" />Pax: <b className="font-extrabold text-slate-900 tabular-nums">{Number(c.total_plates).toLocaleString('en-IN')}</b></p>}
                      {c.menu_rate_paise != null && c.menu_rate_paise > 0 && <p className="flex items-center gap-1.5"><Icon name="fileText" size={12} className="shrink-0 text-slate-400" />Menu rate: <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(c.menu_rate_paise)}</b></p>}
                      {c.venue_rental_paise != null && <p className="flex items-center gap-1.5"><Icon name="building" size={12} className="shrink-0 text-slate-400" />Venue rental: <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(c.venue_rental_paise)}</b></p>}
                      {c.decor_amount_paise != null && c.decor_amount_paise > 0 && <p className="flex items-center gap-1.5"><Icon name="tag" size={12} className="shrink-0 text-slate-400" />Decor: <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(c.decor_amount_paise)}</b></p>}
                      {c.entertainment_amount_paise != null && c.entertainment_amount_paise > 0 && <p className="flex items-center gap-1.5"><Icon name="tag" size={12} className="shrink-0 text-slate-400" />Entertainment: <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(c.entertainment_amount_paise)}</b></p>}
                    </div>
                  ) : multi ? <span className="text-[11.5px] font-semibold text-slate-500">{rows.length} functions</span> : <span className="text-slate-300">—</span>}
                </div>
                <span className="hidden xl:block text-right">
                    {liveSettled ? (
                      <span className="inline-flex items-center text-[10.5px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full uppercase tracking-wide">Settled</span>
                    ) : lbDue ? (
                      <span className={'inline-flex flex-col items-end gap-1 text-[15px] font-extrabold tabular-nums ' + (lbDue.label === 'due' ? 'text-red-600' : 'text-emerald-600')}>
                        {formatPaise(lbDue.amountPaise)}
                        <span className={'px-1.5 py-0.5 rounded-md text-[10.5px] font-bold capitalize ' + (lbDue.label === 'due' ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-700')}>{lbDue.label}</span>
                      </span>
                    ) : !lb && isAdmin && listBalancesLoading ? (
                      <span className="inline-block h-4 w-16 rounded bg-slate-100 animate-pulse" aria-label="Loading balance" />
                    ) : <span className="text-slate-300">—</span>}
                  </span>
                  {/* phone: a right-hand column -- contract no, balance, Tally mark */}
                  <div className="shrink-0 max-w-[45%] flex flex-col items-end gap-1.5 text-right xl:max-w-none xl:flex-row xl:justify-end xl:items-center xl:gap-3">
                    {c.contract_no && <span className="xl:hidden text-[12px] font-bold text-slate-500 tabular-nums">#{c.contract_no}</span>}
                    {liveSettled ? (
                      <span className="xl:hidden inline-flex items-center text-[11px] font-extrabold text-emerald-700 bg-emerald-100 px-2.5 py-1 rounded-full uppercase tracking-wide">Settled</span>
                    ) : lbDue ? (
                      <span className={'xl:hidden inline-flex flex-col items-end gap-0.5 text-[15px] leading-tight font-extrabold tabular-nums ' + (lbDue.label === 'due' ? 'text-red-600' : 'text-emerald-600')}>
                        {formatPaise(lbDue.amountPaise)}
                        <span className={'px-1.5 py-0.5 rounded-md text-[10.5px] font-bold capitalize ' + (lbDue.label === 'due' ? 'bg-red-100 text-red-600' : 'bg-emerald-100 text-emerald-700')}>{lbDue.label}</span>
                      </span>
                    ) : !lb && isAdmin && listBalancesLoading ? (
                      <span className="xl:hidden inline-block h-4 w-16 rounded bg-slate-100 animate-pulse" aria-label="Loading balance" />
                    ) : null}
                    {multi ? (
                      <span className="ml-auto xl:ml-0 text-[11px] font-bold text-slate-500 tabular-nums">{enteredCount}/{rows.length} entered</span>
                    ) : (c.tally_entered_by || canMarkEntered) && (
                      <span onClick={function (ev) { ev.stopPropagation() }} className="ml-auto xl:ml-0">
                        <EnteredMark
                          entered={!!c.tally_entered_by}
                          enteredByName={enteredNames[c.tally_entered_by]}
                          enteredAt={c.tally_entered_at}
                          canToggle={canMarkEntered}
                          canUnenter={c.tally_entered_by === profile.id || isSysAdmin}
                          busy={enteringId === c.id}
                          onToggle={function () { toggleContractEntered(c.id) }}
                        />
                      </span>
                    )}
                  </div>

                  {/* Multi-function contract: each function gets its own line —
                      own date/session/venue, own Venue-dept Pax/rate chips, and
                      critically its own EnteredMark, since "entered in Tally" is
                      tracked per function, not per contract (see fix() notes on
                      sync-events' composite dedup key — collapsing this back to
                      one shared mark would silently hide a not-yet-entered
                      sibling function). The card itself opens the contract's
                      primary function (stopPropagation below so a click on one
                      of these lines instead opens that specific function). */}
                  {multi ? (
                    <div className="basis-full xl:col-span-full mt-3 pt-3 border-t border-dashed border-slate-200 grid gap-2 md:grid-cols-2">
                      {rows.map(function (r) {
                        var rVenueName = r.venue_name ? (venueMap[r.venue_name] ? (venueMap[r.venue_name] + ' — ' + r.venue_name) : r.venue_name) : null
                        var rVenueLine = (r.venue_name !== c.venue_name || r.location) ? [rVenueName, r.location].filter(Boolean).join(' · ') : null
                        var chip = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-slate-200 font-semibold text-slate-500'
                        return (
                          <div key={r.id} role="button" tabIndex={0}
                            onClick={function (ev) { ev.stopPropagation(); setSelected(r); setSelectedAddons(g.addons || null); setSelectedLinkedVenues(g.linkedVenues || []); setSelectedGroupRows(rows) }}
                            onKeyDown={function (ev) { if (ev.key === 'Enter') { setSelected(r); setSelectedAddons(g.addons || null); setSelectedLinkedVenues(g.linkedVenues || []); setSelectedGroupRows(rows) } }}
                            className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 hover:bg-white hover:border-indigo-200 cursor-pointer transition-colors">
                            {/* function name, with its own Tally mark on the right */}
                            <div className="flex items-start justify-between gap-2">
                              <span className="font-display text-[13.5px] font-extrabold text-slate-900 min-w-0">{r.event_name || '—'}</span>
                              {(r.tally_entered_by || canMarkEntered) && (
                                <span onClick={function (ev) { ev.stopPropagation() }} className="shrink-0">
                                  <EnteredMark
                                    entered={!!r.tally_entered_by}
                                    enteredByName={enteredNames[r.tally_entered_by]}
                                    enteredAt={r.tally_entered_at}
                                    canToggle={canMarkEntered}
                                    canUnenter={r.tally_entered_by === profile.id || isSysAdmin}
                                    busy={enteringId === r.id}
                                    onToggle={function () { toggleContractEntered(r.id) }}
                                  />
                                </span>
                              )}
                            </div>
                            <p className="mt-1 flex items-center gap-1.5 text-[12px] font-bold text-slate-700 tabular-nums">
                              <Icon name="calendar" size={12} className="shrink-0 text-slate-500" />
                              {formatDate(r.function_date)}{r.session ? ' · ' + r.session : ''}
                            </p>
                            {rVenueLine && (
                              <p className="mt-1 flex items-start gap-1.5 text-[11.5px] font-semibold text-slate-500">
                                <Icon name="mapPin" size={12} className="shrink-0 mt-0.5 text-slate-400" />
                                <span className="min-w-0">{rVenueLine}</span>
                              </p>
                            )}
                            {r.department === 'Venue' && (r.total_plates || r.menu_rate_paise != null || r.venue_rental_paise != null || r.decor_amount_paise != null || r.entertainment_amount_paise != null) && (
                              <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                                {!!r.total_plates && <span className={chip}>Pax <b className="font-extrabold text-slate-900 tabular-nums">{r.total_plates}</b></span>}
                                {r.menu_rate_paise != null && r.menu_rate_paise > 0 && <span className={chip}>Menu <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(r.menu_rate_paise)}</b></span>}
                                {r.venue_rental_paise != null && <span className={chip}>Rental <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(r.venue_rental_paise)}</b></span>}
                                {r.decor_amount_paise != null && r.decor_amount_paise > 0 && <span className={chip}>Decor <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(r.decor_amount_paise)}</b></span>}
                                {r.entertainment_amount_paise != null && r.entertainment_amount_paise > 0 && <span className={chip}>Entertainment <b className="font-extrabold text-slate-900 tabular-nums">{formatPaise(r.entertainment_amount_paise)}</b></span>}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    /* LMS already computes these per Venue contract (see migration
                       00094's note) — pax was already synced as total_plates, just
                       never shown as a column; menu rate/venue rental/decor/
                       entertainment are new. Scoped to Venue rows only — the other
                       three departments are their own standalone contracts with
                       nothing to decompose. A full-width strip under the row
                       rather than more grid columns, since it's blank dead space
                       for 3 of every 4 rows otherwise. */
                    c.department === 'Venue' && (c.total_plates || c.menu_rate_paise != null || c.venue_rental_paise != null || c.decor_amount_paise != null || c.entertainment_amount_paise != null) && (
                    <div className="xl:hidden basis-full mt-2 flex flex-wrap gap-1 text-[11px]">
                      {!!c.total_plates && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 font-semibold text-slate-500">Pax <b className="text-slate-800 tabular-nums">{c.total_plates}</b></span>
                      )}
                      {c.menu_rate_paise != null && c.menu_rate_paise > 0 && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 font-semibold text-slate-500">Menu rate <b className="text-slate-800 tabular-nums">{formatPaise(c.menu_rate_paise)}</b></span>
                      )}
                      {c.venue_rental_paise != null && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 font-semibold text-slate-500">Venue rental <b className="text-slate-800 tabular-nums">{formatPaise(c.venue_rental_paise)}</b></span>
                      )}
                      {c.decor_amount_paise != null && c.decor_amount_paise > 0 && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 font-semibold text-slate-500">Decor <b className="text-slate-800 tabular-nums">{formatPaise(c.decor_amount_paise)}</b></span>
                      )}
                      {c.entertainment_amount_paise != null && c.entertainment_amount_paise > 0 && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 font-semibold text-slate-500">Entertainment <b className="text-slate-800 tabular-nums">{formatPaise(c.entertainment_amount_paise)}</b></span>
                      )}
                    </div>
                    )
                  )}
                </div>
              )
            })}
        </div>
      )}

      {/* Pagination */}
      {!filterId && totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-center gap-1.5 pt-2">
          {[['«', 1, page === 1, 'First page'], ['‹', page - 1, page === 1, 'Previous page']].map(function (b) {
            return <button key={b[3]} onClick={function () { goPage(b[1]) }} disabled={b[2]} aria-label={b[3]}
              className="h-9 w-9 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-30 disabled:cursor-not-allowed">{b[0]}</button>
          })}
          {Array.from({ length: totalPages }, function (_, i) { return i + 1 }).filter(function (p) {
            return p === 1 || p === totalPages || (p >= page - 2 && p <= page + 2)
          }).map(function (p, i, arr) {
            var showGap = i > 0 && p - arr[i - 1] > 1
            return (
              <span key={p} className="inline-flex items-center gap-1.5">
                {showGap && <span className="px-0.5 text-slate-300">…</span>}
                <button onClick={function () { goPage(p) }} aria-current={p === page ? 'page' : undefined}
                  className={'h-9 min-w-[36px] px-2.5 rounded-lg text-[13px] font-bold tabular-nums transition-colors ' +
                    (p === page ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50')}>{p}</button>
              </span>
            )
          })}
          {[['›', page + 1, page === totalPages, 'Next page'], ['»', totalPages, page === totalPages, 'Last page']].map(function (b) {
            return <button key={b[3]} onClick={function () { goPage(b[1]) }} disabled={b[2]} aria-label={b[3]}
              className="h-9 w-9 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-30 disabled:cursor-not-allowed">{b[0]}</button>
          })}
          <span className="text-[12px] text-slate-500 ml-2">Page {page} of {totalPages}</span>
          <form
            className="flex items-center gap-1 ml-2"
            onSubmit={function (e) {
              e.preventDefault()
              var n = parseInt(pageJump, 10)
              if (n >= 1 && n <= totalPages) goPage(n)
              setPageJump('')
            }}
          >
            <span className="text-[12px] text-slate-500">Go to</span>
            <input
              type="number"
              min={1}
              max={totalPages}
              value={pageJump}
              onChange={function (e) { setPageJump(e.target.value) }}
              placeholder={String(page)}
              className="h-9 w-16 rounded-lg border border-slate-200 bg-white px-2 text-[13px] font-bold tabular-nums text-slate-700"
            />
            <button type="submit" className="h-9 px-3 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-600 hover:bg-slate-50">Go</button>
          </form>
        </div>
      )}

      {/* ═══ CONTRACT DETAIL MODAL — every events_safe field ═══ */}
      <Modal open={!!selected} onClose={function () { setSelected(null); setSelectedAddons(null); setSelectedLinkedVenues([]); setSelectedGroupRows(null) }}
        title={selected ? (selected.event_name || '—') : ''} wide>
        {selected && (function () {
          var addonEventIds = selectedAddons
            ? [].concat(selectedAddons.Decor || [], selectedAddons.Entertainment || []).map(function (g) { return g.rows[0].id })
            : []
          var hasAddons = addonEventIds.length > 0
          // EventLedger's own "Show financials" pool needs every linked
          // Venue sibling too, or it stops agreeing with the Balance box
          // above (which already pools them, see the live-balance effect)
          // the moment one is linked.
          var extraEventIdsForLedger = addonEventIds.concat(selectedLinkedVenues.map(function (lv) { return lv.rows[0].id }))

          // Every linked Venue sibling's own plate/package figures, ADDED to
          // this contract's own -- a real combined deal (e.g. a Sagan +
          // a Wedding the same weekend) really does have 310 Sagan plates
          // plus 600 Wedding plates, one deal with 910 plates total, not two
          // numbers sitting side by side. null across every side stays null
          // (nothing to show); any side alone is just that side's own figure.
          var linkedRows = selectedLinkedVenues.map(function (lv) { return lv.rows[0] })
          function mergedSum(key) {
            var vals = [selected[key]].concat(linkedRows.map(function (r) { return r[key] }))
            if (vals.every(function (v) { return v == null })) return null
            return vals.reduce(function (s, v) { return s + (v || 0) }, 0)
          }
          function paxOf(row) {
            return row.pax != null ? row.pax : (row.total_plates != null && row.complementary_plates != null ? row.total_plates - row.complementary_plates : null)
          }
          var mergedPax = (function () {
            var vals = [paxOf(selected)].concat(linkedRows.map(paxOf))
            if (vals.every(function (v) { return v == null })) return null
            return vals.reduce(function (s, v) { return s + (v || 0) }, 0)
          })()
          var mergedTotalPlates = mergedSum('total_plates')
          // Whole-contract plate quota for the print statement specifically --
          // deliberately NOT mergedTotalPlates (which only ever covers the one
          // function row the modal happened to be opened on, plus a linked
          // Venue addon). The live per-function "Plates" panel is correctly
          // per-function (mergedTotalPlates), but the printed statement's own
          // "FUNCTIONS (N)" table already lists every sibling function's own
          // Pax side by side -- its Total Plates stat tile has to be the sum
          // of all of them, or it reads as just one function's count with no
          // indication the other functions' plates were left out (confirmed
          // live: a 2-function contract's print showed only the opened
          // function's 200, not 200+80=280).
          var groupTotalPlates = (function () {
            var rowsForQuota = (selectedGroupRows && selectedGroupRows.length > 0) ? selectedGroupRows : [selected]
            var sum = null
            rowsForQuota.forEach(function (r) { if (r.total_plates != null) sum = (sum || 0) + Number(r.total_plates) })
            linkedRows.forEach(function (r) { if (r.total_plates != null) sum = (sum || 0) + Number(r.total_plates) })
            return sum
          })()
          var mergedComplementary = mergedSum('complementary_plates')
          var mergedVenueRental = mergedSum('venue_rental_paise')
          var mergedVenueMenu = mergedSum('venue_menu_paise')
          var mergedDecorAmount = mergedSum('decor_amount_paise')
          var mergedEntAmount = mergedSum('entertainment_amount_paise')
          // Other same-contract functions (e.g. a HALDI alongside the WEDDING
          // being viewed) -- confirmed live: LMS's own total_amt_paise on a
          // multi-function contract is the whole contract's total, not just
          // this one function's slice, so addons_json's residual (totalAmtP
          // minus just THIS row's own venue/decor/entertainment split) ends
          // up equal to the sibling's entire package, mislabeled as a vague
          // "Add-on" on whichever function happens to be open. Showing the
          // sibling's own real package breakdown here (same shape as the
          // Package card above) replaces that guesswork with its actual
          // numbers -- see the addons_json gate below.
          var siblingRows = (selectedGroupRows || []).filter(function (r) { return r.id !== selected.id })

          async function printStatement() {
            if (!liveBalance || printing) return
            setPrinting(true)
            try {
              // [selected.id].concat(addonEventIds) (the old poolIds) only
              // ever covered the ONE function row each of selected/an add-on
              // happened to be opened on -- a multi-function contract (e.g.
              // Lunch+Dinner+Sagan, or Sahiba's own WEDDING/HALDI/SANGEET)
              // has its collections spread across every sibling function's
              // own event id, same gap EventLedger's Transactions tab
              // already closes for its own query (see its own "sameContract"
              // pool) -- confirmed live, two of three real Ambria Ops
              // collections on Sahiba were silently dropped from the print
              // while the Transactions tab showed all three. Queried fresh
              // by contract_no+department here (not off selectedGroupRows,
              // which only ever reflects whatever the current list's own
              // filters happened to have loaded) so it's never short a
              // function the same way the Balance box above isn't.
              var addonGroupsList = [].concat(selectedAddons ? (selectedAddons.Decor || []) : [], selectedAddons ? (selectedAddons.Entertainment || []) : [])
              // Every linked Venue sibling pools its own collections in here
              // the exact same way an add-on contract does -- poolIdsFor
              // doesn't care what department it's given.
              addonGroupsList = addonGroupsList.concat(selectedLinkedVenues)
              var poolIdsNested = await Promise.all(
                [poolIdsFor(selected.contract_no, selected.department, selected.id)]
                  .concat(addonGroupsList.map(function (g) { var a = g.rows[0]; return poolIdsFor(a.contract_no, a.department, a.id) }))
              )
              var poolIds = [].concat.apply([], poolIdsNested)

              // Fresh read, same reason the rest of this export re-fetches
              // rather than trusting already-loaded state (see the long note
              // above about a print being authoritative). Face value, no
              // masking convention -- these aren't LMS data.
              var functionAddonsRes = await supabase.from('event_addons')
                .select('name, qty, rate_paise, amount_paise, description, event_id, created_at, events(event_name)')
                .in('event_id', poolIds).is('deleted_at', null).order('created_at')
              var functionAddonsRows = functionAddonsRes.data || []
              var functionAddonsTotalPaise = functionAddonsRows.reduce(function (s, a) { return s + Number(a.amount_paise || 0) }, 0)

              // Extra Plate activity across the same pool of function rows
              // the add-ons/collections above already use (siblings + any
              // linked Venue) -- same issued/charged/returned/waste shape
              // Events.jsx's own on-screen "Extra Plates" card computes,
              // folded here into the print's simpler 4-box summary (Total
              // plates / Extras / Returned / Actual used) instead of that
              // card's full 5-metric breakdown.
              var extraPlateRes = await Promise.all([
                supabase.from('extra_plate_issues').select('plates_count, status').in('event_id', poolIds),
                supabase.from('extra_plate_collections').select('extras_charged, plates_returned, status').in('event_id', poolIds),
              ])
              var epIssuedActive = (extraPlateRes[0].data || []).reduce(function (s, r) {
                return r.status === 'active' ? s + Number(r.plates_count || 0) : s
              }, 0)
              var epReturnedActive = 0, epWasteActive = 0
              ;(extraPlateRes[1].data || []).forEach(function (r) {
                if (r.status !== 'active' && r.status != null && r.status !== '') return
                var charged = Number(r.extras_charged || 0)
                var returned = Number(r.plates_returned || 0)
                if (charged === 0) epWasteActive += returned
                else epReturnedActive += returned
              })
              var plateReturnedTotal = epReturnedActive + epWasteActive
              var plateActualUsed = Math.max(0, epIssuedActive - plateReturnedTotal)
              // "Extras" means plates actually used BEYOND the contracted
              // quota -- same max(0, consumed - quota) formula plateInfo.js's
              // computePlateSummary already gets right elsewhere. This was
              // wrongly set to the raw issued count (epIssuedActive) instead,
              // which double-counts: an event issued exactly at quota with
              // some returned (e.g. 80 issued, 80 quota, 24 returned, 56
              // actually used) showed Extras=80 -- the whole issued count --
              // when nothing was actually over quota at all.
              var plateQuotaForExtras = (selected.department === 'Venue' || selected.department === 'Catering') ? Number(groupTotalPlates || 0) : 0
              var plateExtras = Math.max(0, plateActualUsed - plateQuotaForExtras)

              // pkg is scaled PER ROW before summing (not summed raw then
              // doubled once at the call site) -- a Venue contract with
              // several add-ons can easily mix a normal half-entered one
              // with an lms_full_value one, and doubling the combined sum
              // afterward would double the already-correct one too.
              function addonPkgTax(dept) {
                var list = (selectedAddons && selectedAddons[dept]) || []
                var pkg = 0, tax = 0
                list.forEach(function (g) {
                  var a = g.rows[0]
                  var pkgFromTotal = a.total_amount_paise > 0
                  var pkgRaw = pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)
                  pkg += pkgRaw * (a.lms_full_value ? 1 : 2)
                  if (pkgFromTotal) tax += Number(a.tax_amount_paise || 0)
                })
                return { pkg: pkg, tax: tax }
              }

              // The print export always reveals the TRUE scale, regardless of
              // the live pkgX2/cashX10 toggles above -- LMS enters the package
              // total at half its real value (see pkgX2's own note) and the
              // app logs collected cash at a hidden ÷10 scale (see
              // fn_extra_plate_collect); this statement exists specifically
              // to show finance the real numbers, not the masked defaults.
              // Re-fetched fresh here rather than trusting the already-loaded
              // liveBalance state -- that only reloads when selected.id/
              // selectedAddons changes (see its own effect above), so a
              // collection made elsewhere while this same modal sat open
              // (or a very recent one the effect just hasn't caught up with
              // yet) wouldn't be reflected in it. A printed statement is
              // meant to be authoritative, so it gets its own up-to-the-
              // moment read instead of risking a stale on-screen snapshot --
              // this is exactly the shape of a reported mismatch (print
              // showed Pending — bank where the Balance box, reopened after,
              // showed Settled: the gap matched a cash collection landing
              // between the two reads almost paisa-for-paisa).
              var addonPrimariesForBalance = [].concat(selectedAddons ? (selectedAddons.Decor || []) : [], selectedAddons ? (selectedAddons.Entertainment || []) : []).map(function (g) { return g.rows[0] })
              addonPrimariesForBalance = addonPrimariesForBalance.concat(selectedLinkedVenues.map(function (lv) { return lv.rows[0] }))
              var balance = (addonPrimariesForBalance.length > 0
                ? await fetchConsolidatedContractBalance([selected].concat(addonPrimariesForBalance)).then(function (r) { return r && r.total })
                : await fetchContractBalanceSummary(selected.id)) || liveBalance

              var venuePkg = Number(selected.total_amount_paise || 0) * (selected.lms_full_value ? 1 : 2)
              var venueTax = Number(selected.tax_amount_paise || 0)
              var decor = addonPkgTax('Decor')
              var ent = addonPkgTax('Entertainment')
              // Same net_amount_paise-fallback / tax-only-when-total rule as
              // the on-screen linkedTrue (and decor/ent above) -- so a
              // linked contract with no Deal Amount entered at all agrees
              // between print and screen instead of the print alone showing
              // a bare 0 + its tax. One entry per linked Venue sibling.
              var linkedVenueCalcs = selectedLinkedVenues.map(function (lv) {
                var row = lv.rows[0]
                var pkgFromTotal = row.total_amount_paise > 0
                var pkg = (pkgFromTotal ? row.total_amount_paise : (row.net_amount_paise || 0)) * (row.lms_full_value ? 1 : 2)
                var tax = pkgFromTotal ? Number(row.tax_amount_paise || 0) : 0
                return { row: row, pkg: pkg, tax: tax }
              })
              var linkedPkg = linkedVenueCalcs.reduce(function (s, c) { return s + c.pkg }, 0)
              var linkedTax = linkedVenueCalcs.reduce(function (s, c) { return s + c.tax }, 0)
              // decor.pkg/ent.pkg are already scaled per row inside
              // addonPkgTax -- no second *2 here.
              var totalDealPaise = venuePkg + venueTax + decor.pkg + decor.tax + ent.pkg + ent.tax + linkedPkg + linkedTax + functionAddonsTotalPaise
              var advCashPaise = Number(balance.collected_cash_paise || 0) * 10
              var advBankPaise = Number(balance.collected_bank_paise || 0)
              var totalCollectedPaise = advCashPaise + advBankPaise
              var surplusPaise = totalCollectedPaise > totalDealPaise ? totalCollectedPaise - totalDealPaise : 0
              // A Function Add-on has no collection flow of its own, but real
              // money collected beyond what the package's own cash+bank+tax
              // targets needed (a genuine over-collection -- pendingCashPaise
              // going negative, the only pending figure settleAcrossChannels
              // ever lets go negative) still counts toward it. Confirmed live,
              // contract #00848: Venue over-collected by exactly Rs.36,800
              // (its own cash/bank/tax targets fully met, Rs.6,86,800 collected
              // against a Rs.6,50,000 deal) while a Rs.36,800 Function Add-on
              // sat completely unaccounted for -- the true combined deal
              // (Rs.6,86,800) was fully settled, but the two never netted
              // against each other, so isSettled stayed false and Pending --
              // Function Add-ons kept showing the full amount forever.
              var addonsCalc = reconcileFunctionAddons(balance, functionAddonsTotalPaise)
              var pendingCashPaise = addonsCalc.pendingCashPaise
              var pendingBankPaise = addonsCalc.pendingBankPaise
              var functionAddonsDuePaise = addonsCalc.addonDuePaise
              var isSettled = addonsCalc.settled

              var packageLines = [{
                label: selected.department === 'Venue' ? 'Venue Contract package' : selected.department + ' Contract package',
                pkgPaise: venuePkg, taxPaise: venueTax,
              }]
              if (decor.pkg > 0) packageLines.push({ label: 'Add-on Decor package', pkgPaise: decor.pkg, taxPaise: decor.tax })
              if (ent.pkg > 0) packageLines.push({ label: 'Add-on Entertainment package', pkgPaise: ent.pkg, taxPaise: ent.tax })
              linkedVenueCalcs.forEach(function (c) {
                packageLines.push({ label: 'Linked Venue contract #' + c.row.contract_no + ' package', pkgPaise: c.pkg, taxPaise: c.tax })
              })

              // LMS's own per-department split of this Venue contract's total
              // (Menu rate/Venue rental/Venue+Menu/Decor amount/Entertainment
              // amount) -- the same fields the on-screen detail list already
              // shows further down. These turn out to carry the same ÷2 LMS
              // entry habit as total_amount_paise (not just that one field as
              // previously assumed here) -- the print always reveals true
              // scale (see the comment above this block), so doubled here,
              // UNLESS lms_full_value says otherwise. mergedVenueRental/etc.
              // (mergedSum, above) are the RAW merged sum of selected's and
              // every linked Venue sibling's own figures -- each side needs
              // its OWN row's lms_full_value applied before summing, since
              // the linked contracts can disagree on it.
              function mergedMoneyTrue(key) {
                var vals = [selected[key]].concat(linkedRows.map(function (r) { return r[key] }))
                if (vals.every(function (v) { return v == null })) return null
                return (selected[key] || 0) * (selected.lms_full_value ? 1 : 2)
                  + linkedRows.reduce(function (s, r) { return s + (r[key] || 0) * (r.lms_full_value ? 1 : 2) }, 0)
              }
              var packageBreakdown = [
                ['Menu rate', selected.menu_rate_paise > 0 ? selected.menu_rate_paise * (selected.lms_full_value ? 1 : 2) : null],
                ['Venue rental', mergedVenueRental != null ? mergedMoneyTrue('venue_rental_paise') : null],
                ['Venue + Menu', mergedVenueMenu != null ? mergedMoneyTrue('venue_menu_paise') : null],
                ['Decor amount', mergedDecorAmount > 0 ? mergedMoneyTrue('decor_amount_paise') : null],
                ['Entertainment amount', mergedEntAmount > 0 ? mergedMoneyTrue('entertainment_amount_paise') : null],
              ].filter(function (r) { return r[1] != null }).map(function (r) { return { label: r[0], amountPaise: r[1] } })

              // Multi-function contract (Lunch+Dinner+Sagan etc. under one
              // contract_no, see groupsMap above) -- selected is only ever
              // one of those function rows, selectedGroupRows carries every
              // sibling. Just [selected] (nothing to list) on a single-
              // function contract. Same shape reused below for a multi-
              // function ADD-ON contract (page 3) -- rows[0] alone would
              // silently show only one of its own functions' date/session,
              // same gap this was just added to close for the primary
              // contract above.
              function rowsToFunctions(rows) {
                return (rows || []).map(function (r) {
                  return {
                    name: r.event_name || '—',
                    date: r.function_date ? formatDate(r.function_date) : '—',
                    session: r.session || '—',
                    venue: [r.venue_name ? (venueMap[r.venue_name] ? (venueMap[r.venue_name] + ' — ' + r.venue_name) : r.venue_name) : null, r.location].filter(Boolean).join(' · ') || '—',
                    pax: (r.department === 'Venue' || r.department === 'Catering') && r.total_plates != null ? r.total_plates : null,
                  }
                })
              }
              var functions = (selectedGroupRows && selectedGroupRows.length > 1) ? rowsToFunctions(selectedGroupRows) : []

              // LMS's own itemized Addons list on this Venue contract (e.g.
              // "L.L. ₹25,000") -- the same addons_json the on-screen detail
              // list already shows. This is a residual (total_amt minus
              // venue_menu/venue_rental/decor/entertainment -- see sync-events'
              // addonsTotalP), every term of which carries LMS's own ÷2 entry
              // habit (same as menu_rate_paise/venue_rental_paise/etc. above),
              // so the residual itself is at that same half scale -- doubled
              // here same as those, for the print's real-scale-only promise.
              var addonItemsList = Array.isArray(selected.addons_json) ? selected.addons_json : []
              var addonItems = addonItemsList.map(function (it) { return { label: it.label, amountPaise: (Number(it.amount_paise) || 0) * (selected.lms_full_value ? 1 : 2) } })
              var addonItemsTotalPaise = addonItems.reduce(function (s, it) { return s + it.amountPaise }, 0)

              var addonContracts = []
              ;['Decor', 'Entertainment'].forEach(function (dept) {
                var list = (selectedAddons && selectedAddons[dept]) || []
                list.forEach(function (g) {
                  var a = g.rows[0]
                  var pkgFromTotal = a.total_amount_paise > 0
                  var pkgRaw = pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)
                  addonContracts.push({
                    chipLabel: 'Add-on ' + dept,
                    department: dept,
                    contractNo: a.contract_no || '—',
                    contractDate: a.contract_date ? formatDate(a.contract_date) : '—',
                    functionDate: a.function_date ? formatDate(a.function_date) : '—',
                    session: a.session || '—',
                    pkgPaise: pkgRaw * (a.lms_full_value ? 1 : 2),
                    taxPaise: pkgFromTotal ? Number(a.tax_amount_paise || 0) : 0,
                    // Multi-function add-on (e.g. a Decor contract covering
                    // its own Wedding+Haldi+Sangeet) -- functionDate/session
                    // above are only ever rows[0]'s, same gap just fixed for
                    // the primary contract's own Functions table.
                    functions: g.rows.length > 1 ? rowsToFunctions(g.rows) : null,
                    salesperson: salespersonOf(a),
                  })
                })
              })
              // Every linked Venue sibling prints on this same page, the
              // same card shape as an add-on -- each is a real contract in
              // its own right (own package, own functions), not folded
              // line-by-line into the primary's own package breakdown above.
              linkedVenueCalcs.forEach(function (c, ci) {
                var lvRows = selectedLinkedVenues[ci].rows
                addonContracts.push({
                  chipLabel: 'Linked Venue',
                  department: 'Venue',
                  contractNo: c.row.contract_no || '—',
                  contractDate: c.row.contract_date ? formatDate(c.row.contract_date) : '—',
                  functionDate: c.row.function_date ? formatDate(c.row.function_date) : '—',
                  session: c.row.session || '—',
                  pkgPaise: c.pkg,
                  taxPaise: c.tax,
                  functions: lvRows.length > 1 ? rowsToFunctions(lvRows) : null,
                  salesperson: salespersonOf(c.row),
                })
              })
              // Decor/Entertainment are the only real "add-on contract" types
              // this app folds under a Venue (or, for outdoor work with no
              // Venue contract, a Decor/Entertainment anchor) -- Catering is
              // its own standalone department contract (see
              // ExtraPlateCollect.jsx / StoreRequisitionForm.jsx grouping it
              // with Venue, never as a selectedAddons entry), so it has no
              // "missing" note here. The anchor's OWN department is also
              // excluded -- when selected itself IS the Decor contract (the
              // outdoor anchor case), it's not "missing", it's this deal's
              // own primary contract, just never listed as one of its own
              // add-ons.
              var missingAddonDepts = ['Decor', 'Entertainment'].filter(function (dept) {
                return dept !== selected.department && !addonContracts.some(function (a) { return a.department === dept })
              })

              // Collection rows directly reference the event id; a cancelled
              // one is usually just that same row with status flipped
              // (confirmed live) -- the separate 'collection_cancel' reversal
              // leg (a different row, referencing the original row's own id,
              // not an event id) is fetched as a second pass so either
              // cancellation shape still shows up here.
              var collRes = await supabase.from('wallet_transactions')
                .select('id, reference_type, reference_id, payment_mode, amount_paise, status, created_at, performed_by, description')
                .in('reference_id', poolIds.map(String))
                .eq('reference_type', 'collection')
                .order('created_at', { ascending: true })
              var collRows = collRes.data || []
              var collById = {}
              collRows.forEach(function (w) { collById[String(w.id)] = w })
              var cancelRes = collRows.length > 0
                ? await supabase.from('wallet_transactions')
                    .select('id, reference_type, reference_id, payment_mode, amount_paise, status, created_at, performed_by, description')
                    .in('reference_id', collRows.map(function (w) { return String(w.id) }))
                    .eq('reference_type', 'collection_cancel')
                : { data: [] }
              var allRows = collRows.concat(cancelRes.data || []).sort(function (a, b) {
                return (a.created_at || '').localeCompare(b.created_at || '')
              })

              var performerIds = [...new Set(allRows.map(function (w) { return w.performed_by }).filter(Boolean))]
              var names = {}
              if (performerIds.length > 0) {
                var nameRes = await supabase.rpc('fn_profile_names', { p_ids: performerIds })
                ;(nameRes.data || []).forEach(function (p) { names[p.id] = p.name })
              }

              // A cancelled original (status flipped on its own row) is void --
              // it never happened, excluded from both In and Out. The
              // separate 'collection_cancel' reversal row is a real,
              // completed transaction in its own right (confirmed live: this
              // contract carries both for the same cancellation) -- money
              // that genuinely moved back out, so it's counted in Out, not
              // folded invisibly into "nothing happened" alongside the
              // original it reverses.
              var transactions = allRows.map(function (w) {
                var isCancelLeg = w.reference_type === 'collection_cancel'
                var original = isCancelLeg ? collById[String(w.reference_id)] : null
                var mode = (original && original.payment_mode) || w.payment_mode
                var voided = !isCancelLeg && w.status === 'cancelled'
                var dt = new Date(w.created_at)
                return {
                  date: formatDate(w.created_at),
                  time: isNaN(dt) ? '' : dt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
                  type: isCancelLeg ? 'Collection reversal' : 'Collection',
                  source: 'OPs',
                  mode: mode === 'bank' ? 'Bank' : 'Cash',
                  amountPaise: Math.abs((original && original.amount_paise) || w.amount_paise || 0),
                  handledBy: names[w.performed_by] || null,
                  // The cancel leg's own description is usually just "Collection
                  // cancelled" boilerplate -- the original collection's own note
                  // (what it was actually for) reads better here regardless of
                  // which leg this row is.
                  description: (original && original.description) || w.description || null,
                  statusLabel: voided ? 'Cancelled' : (isCancelLeg ? 'Reversed' : 'Completed'),
                  voided: voided,
                  isReversal: isCancelLeg,
                  _sortKey: w.created_at || '',
                }
              })
              // LMS's own payment history (collected outside Ambria Ops'
              // wallet entirely -- same read the Wallet's Collect flow and
              // EventLedger's Transactions tab already use, see
              // fetchContractBalanceSummary/fetchLmsCollected in
              // contractBalance.js) -- without this, the print export only
              // ever showed money collected through this app's own wallet,
              // silently dropping anything collected straight into LMS even
              // though the Balance box above already folds it into Advance
              // received. One contract (Venue) + department can carry its own
              // LMS history; each add-on contract is its own separate
              // contract_no+department, so it's fetched for those too.
              async function fetchLmsRows(contractNo, department) {
                if (!contractNo) return []
                var sessionRes = await supabase.auth.getSession()
                var token = sessionRes.data && sessionRes.data.session ? sessionRes.data.session.access_token : null
                var res = await supabase.functions.invoke('lms-payment-collections', {
                  body: { contract_no: contractNo, department: department || '' },
                  headers: token ? { Authorization: 'Bearer ' + token } : {},
                })
                if (res.error) return []
                return (res.data && res.data.data) || []
              }
              var lmsTargets = [{ contractNo: selected.contract_no, department: selected.department }]
              ;['Decor', 'Entertainment'].forEach(function (dept) {
                ((selectedAddons && selectedAddons[dept]) || []).forEach(function (g) {
                  var a = g.rows[0]
                  if (a.contract_no) lmsTargets.push({ contractNo: a.contract_no, department: dept })
                })
              })
              linkedVenueCalcs.forEach(function (c) { if (c.row.contract_no) lmsTargets.push({ contractNo: c.row.contract_no, department: 'Venue' }) })
              var lmsRowsNested = await Promise.all(lmsTargets.map(function (t) { return fetchLmsRows(t.contractNo, t.department) }))
              var lmsRows = [].concat.apply([], lmsRowsNested)
              // LMS reports cash at the same hidden ÷10 scale as everywhere
              // else (see lms-payment-collections' own note) -- revealed here
              // the same way advCashPaise is above, so it lines up with the
              // rest of this (always fully revealed) statement; bank is
              // already true scale.
              var lmsTransactions = lmsRows.map(function (p) {
                var isCash = String(p.pay_mode || '').toLowerCase().indexOf('cash') !== -1
                var raw = Number(p.net_amount_paise || 0)
                // LMS's pr_status is a bare letter code ("C"/"N"), never the word
                // "cancel" -- a substring check here could never match. See
                // isLmsRowCancelled's own note: confirmed live against a real
                // mis-entered collection (status "C", cancel_remarks explaining it).
                var voided = isLmsRowCancelled(p)
                var dt = p.date ? new Date(p.date) : null
                return {
                  date: formatDate(p.date),
                  time: '',
                  type: 'LMS Collection',
                  source: 'LMS',
                  mode: isCash ? 'Cash' : 'Bank',
                  amountPaise: Math.abs(isCash ? raw * 10 : raw),
                  handledBy: p.entry_by || null,
                  description: p.remarks || p.cancel_remarks || null,
                  statusLabel: voided ? 'Cancelled' : 'Completed',
                  voided: voided,
                  isReversal: false,
                  _sortKey: (dt && !isNaN(dt)) ? dt.toISOString() : '',
                }
              })
              transactions = transactions.concat(lmsTransactions).sort(function (a, b) {
                return (a._sortKey || '').localeCompare(b._sortKey || '')
              })

              // The table's own In/Out/Net, derived from exactly the rows it
              // lists, gross -- a voided Ambria Ops original genuinely was
              // collected (it belongs in In) and its reversal genuinely paid
              // that back out (it belongs in Out); excluding the voided row
              // from In instead of letting its own reversal net it back out
              // understated In by the full cancelled amount, same gross/net
              // convention the in-app Transactions tab already uses.
              //
              // LMS rows are NOT the same shape: a cancelled LMS collection
              // (source: 'LMS', voided: true) never gets a paired reversal --
              // LMS just flips a status flag on the same row (see
              // isLmsRowCancelled) -- so nothing would ever land in Out to net
              // it back out. Counting it in In the way an Ambria Ops voided
              // row is counted would overstate the total by the full
              // cancelled amount with nothing to offset it (confirmed live:
              // exactly this inflated a real contract's collections by
              // ₹19,90,000). An LMS voided row is excluded from both sides
              // entirely -- still listed below, struck through, for audit.
              var txInPaise = 0, txOutPaise = 0
              transactions.forEach(function (t) {
                if (t.voided && t.source === 'LMS') return
                if (t.isReversal) txOutPaise += t.amountPaise
                else txInPaise += t.amountPaise
              })

              await generateContractStatementPdf({
                contractNo: selected.contract_no,
                printedOn: formatDate(new Date().toISOString()),
                clientName: selected.client_name ? titleCase(selected.client_name) : '—',
                salesperson: salespersonOf(selected) || '—',
                contact: selected.contact_number || '—',
                contractDate: selected.contract_date ? formatDate(selected.contract_date) : '—',
                functionDate: selected.function_date ? formatDate(selected.function_date) : '—',
                department: selected.department || '—',
                session: selected.session || '—',
                venue: selected.venue_name || '—',
                venueType: venueTypeLabel(selected.contract_type),
                location: selected.location || '—',
                address: selected.address || '—',
                totalPlates: (selected.department === 'Venue' || selected.department === 'Catering') ? groupTotalPlates : null,
                plateExtras: plateExtras,
                plateReturned: plateReturnedTotal,
                plateActualUsed: plateActualUsed,
                functions: functions,
                packageBreakdown: packageBreakdown,
                addonItems: addonItems,
                addonItemsTotalPaise: addonItemsTotalPaise,
                functionAddons: functionAddonsRows.map(function (a) {
                  return {
                    name: a.name,
                    qty: a.qty,
                    ratePaise: a.rate_paise,
                    amountPaise: a.amount_paise,
                    description: a.description,
                    eventLabel: a.events && a.events.event_name ? a.events.event_name : null,
                    addedDate: a.created_at ? formatDate(a.created_at) : null,
                  }
                }),
                functionAddonsTotalPaise: functionAddonsTotalPaise,
                functionAddonsDuePaise: functionAddonsDuePaise,
                packageLines: packageLines,
                totalDealPaise: totalDealPaise,
                advCashPaise: advCashPaise,
                advBankPaise: advBankPaise,
                pendingCashPaise: pendingCashPaise,
                pendingBankPaise: pendingBankPaise,
                totalPendingPaise: addonsCalc.totalPendingPaise,
                surplusPaise: surplusPaise,
                status: isSettled ? 'Settled' : null,
                addonContracts: addonContracts,
                missingAddonDepts: missingAddonDepts,
                transactions: transactions,
                totals: { inPaise: txInPaise, outPaise: txOutPaise, netPaise: txInPaise - txOutPaise },
              })
            } catch (e) {
              alert('Could not generate the statement: ' + e.message)
            } finally {
              setPrinting(false)
            }
          }

          return (
          <div className="space-y-4 text-sm">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                {selected.is_tentative && <Badge color="amber">Tentative — no LMS contract yet</Badge>}
                {selected.department && <Badge color="indigo">{selected.department}</Badge>}
                {selected.status && <Badge color="gray">{selected.status}</Badge>}
              </div>
              {isAdmin && canExportStatement && liveBalance && (
                // Same small, discrete grey dot as the pkgX2 "show true
                // package amount" toggle elsewhere in this modal -- Print
                // doesn't need its own labeled button competing with the
                // badges for attention.
                <button type="button" disabled={printing}
                  onClick={printStatement}
                  title={printing ? 'Preparing statement…' : 'Print statement'}
                  className={'w-2 h-2 rounded-full transition-colors disabled:cursor-wait ' + (printing ? 'bg-amber-400' : 'bg-slate-200 opacity-25 hover:opacity-50')} />
              )}
            </div>

            {/* The same fields, grouped: what the contract is, who it is for,
                when / where, the plates, and the package money -- each its own
                card instead of one long run of label / value lines. */}
            {(function () {
              var plateDept = selected.department === 'Venue' || selected.department === 'Catering'
              var groups = [
                { title: 'Contract', icon: 'fileText', rows: [
                  ['Contract #', selected.contract_no],
                  ['Contract date', selected.contract_date ? formatDate(selected.contract_date) : null],
                  ['Tentative created', selected.is_tentative && selected.tentative_created_at ? formatDate(selected.tentative_created_at) : null],
                  ['Salesperson', salespersonOf(selected)],
                  ['Enquiry mode', selected.enquiry_mode],
                  ['Priority', selected.priority],
                  ['LMS Event ID', selected.lms_event_id],
                  ['Last synced', selected.synced_at ? formatDate(selected.synced_at) : null],
                ] },
                { title: 'Client', icon: 'user', rows: [
                  ['Client', selected.client_name ? titleCase(selected.client_name) : null],
                  ['Contact person', selected.contact_person],
                  ['Contact number', selected.contact_number],
                  ['Secondary contact', selected.secondary_contact],
                ] },
                { title: 'Function & venue', icon: 'calendar', rows: [
                  ['Function date', selected.function_date ? formatDate(selected.function_date) : null],
                  ['Function type', selected.function_type],
                  ['Session', selected.session],
                  ['Venue type', venueTypeLabel(selected.contract_type)],
                  ['Venue', selected.venue_name ? (venueMap[selected.venue_name] ? (venueMap[selected.venue_name] + ' — ' + selected.venue_name) : selected.venue_name) : null],
                  ['Location', selected.location],
                  ['Address', selected.address],
                  ['Catering', selected.catering],
                ] },
                // Decor/Entertainment contracts carry no plate data at all in
                // LMS (sync-events' dep.pax/freePax/extraPlate are null for
                // both) -- total_plates/complementary_plates land as a bare 0
                // rather than null, so without this department gate every
                // Decor/Entertainment contract would show a false "0 Pax".
                // selected.pax is only set on a manually-created tentative
                // contract; for synced ones the paying count is derived
                // (total_plates already includes the free quota). Extra Plate
                // Rate is LMS's per-plate RATE only -- the charged amount, if
                // any, lives in extra_plate_collections (#00568: rate x free
                // pax once showed a phantom Rs 25,000).
                { title: 'Plates', icon: 'users', rows: plateDept ? [
                  ['Total plates', mergedTotalPlates],
                  ['Pax', mergedPax],
                  ['Extra', mergedComplementary],
                  ['Plates used', platesUsed != null ? platesUsed : <span className="inline-block w-8 h-3.5 rounded bg-slate-100 animate-pulse align-middle" aria-label="Loading plates used" />],
                  ['Extra Plate Rate', selected.extra_plates_charge > 0 ? formatPaise(selected.extra_plates_charge) : null],
                ] : [
                  ['Extra Plate Rate', selected.extra_plates_charge > 0 ? formatPaise(selected.extra_plates_charge) : null],
                ] },
                { title: 'Package', icon: 'rupee', rows: [
                  ['Menu rate', selected.menu_rate_paise > 0 ? formatPaise(selected.menu_rate_paise) : null],
                  ['Venue rental', mergedVenueRental != null ? formatPaise(mergedVenueRental) : null],
                  ['Venue + Menu', mergedVenueMenu != null ? formatPaise(mergedVenueMenu) : null],
                  ['Decor amount', mergedDecorAmount > 0 ? formatPaise(mergedDecorAmount) : null],
                  ['Entertainment amount', mergedEntAmount > 0 ? formatPaise(mergedEntAmount) : null],
                ] },
              ].map(function (g) {
                return Object.assign({}, g, { rows: g.rows.filter(function (row) { return row[1] != null && row[1] !== '' }) })
              }).filter(function (g) { return g.rows.length > 0 })
              return (
                <div className="grid gap-3 sm:grid-cols-2">
                  {groups.map(function (g) {
                    return (
                      <section key={g.title} className="rounded-2xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)] overflow-hidden">
                        <h4 className="flex items-center gap-2 px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-[11px] font-extrabold uppercase tracking-[0.08em] text-slate-500">
                          <span className="w-6 h-6 rounded-lg bg-indigo-100 text-indigo-600 inline-flex items-center justify-center"><Icon name={g.icon} size={13} /></span>
                          {g.title}
                        </h4>
                        <dl className="px-4 py-2 divide-y divide-slate-100">
                          {g.rows.map(function (row) {
                            return (
                              <div key={row[0]} className="flex items-baseline justify-between gap-3 py-1.5">
                                <dt className="text-[12.5px] font-semibold text-slate-500 shrink-0">{row[0]}</dt>
                                <dd className="text-[13px] font-bold text-slate-900 text-right break-words min-w-0 tabular-nums">{row[1]}</dd>
                              </div>
                            )
                          })}
                        </dl>
                      </section>
                    )
                  })}
                </div>
              )
            })()}

            {/* Each other function sharing this contract gets its own
                Package card -- same fields, same shape, just scoped to that
                one row instead of the merged/selected one above. */}
            {siblingRows.length > 0 && (
              <div className="grid gap-3 sm:grid-cols-2">
                {siblingRows.map(function (r) {
                  var rows = [
                    ['Function date', r.function_date ? formatDate(r.function_date) : null],
                    ['Total plates', r.total_plates],
                    ['Menu rate', r.menu_rate_paise > 0 ? formatPaise(r.menu_rate_paise) : null],
                    ['Venue rental', r.venue_rental_paise != null ? formatPaise(r.venue_rental_paise) : null],
                    ['Venue + Menu', r.venue_menu_paise != null ? formatPaise(r.venue_menu_paise) : null],
                    ['Decor amount', r.decor_amount_paise > 0 ? formatPaise(r.decor_amount_paise) : null],
                    ['Entertainment amount', r.entertainment_amount_paise > 0 ? formatPaise(r.entertainment_amount_paise) : null],
                  ].filter(function (row) { return row[1] != null && row[1] !== '' })
                  if (rows.length === 0) return null
                  return (
                    <section key={'sib-' + r.id} className="rounded-2xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)] overflow-hidden">
                      <h4 className="flex items-center gap-2 px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-[11px] font-extrabold uppercase tracking-[0.08em] text-slate-500">
                        <span className="w-6 h-6 rounded-lg bg-indigo-100 text-indigo-600 inline-flex items-center justify-center"><Icon name="rupee" size={13} /></span>
                        Package — {r.event_name || 'Other function'}
                      </h4>
                      <dl className="px-4 py-2 divide-y divide-slate-100">
                        {rows.map(function (row) {
                          return (
                            <div key={row[0]} className="flex items-baseline justify-between gap-3 py-1.5">
                              <dt className="text-[12.5px] font-semibold text-slate-500 shrink-0">{row[0]}</dt>
                              <dd className="text-[13px] font-bold text-slate-900 text-right break-words min-w-0 tabular-nums">{row[1]}</dd>
                            </div>
                          )
                        })}
                      </dl>
                    </section>
                  )
                })}
              </div>
            )}

            {/* LMS's own itemized Addons list on this Venue contract (e.g.
                "L.L. ₹25,000") — distinct from Decor amount/Entertainment
                amount above, which are each their own lumpsum split field,
                not an itemized list. Skipped once a sibling function's own
                card (above) is showing instead -- on a multi-function
                contract this residual is that sibling's package money, not a
                real add-on, so showing both would put the same money on
                screen twice under two different labels. */}
            {siblingRows.length === 0 && Array.isArray(selected.addons_json) && selected.addons_json.length > 0 && (
              <div>
                <p className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-1.5">Add-ons</p>
                <div className="space-y-1">
                  {selected.addons_json.map(function (it, i) {
                    return (
                      <div key={i} className="flex justify-between gap-3 text-xs">
                        <span className="text-gray-600">{it.label}</span>
                        <span className="font-semibold text-gray-800">{formatPaise(it.amount_paise)}</span>
                      </div>
                    )
                  })}
                </div>
                <div className="flex justify-between gap-3 mt-1.5 pt-1.5 border-t border-gray-100 text-xs font-bold">
                  <span className="text-indigo-700">Total add-ons</span>
                  <span className="text-indigo-700">
                    {formatPaise(selected.addons_json.reduce(function (s, it) { return s + (Number(it.amount_paise) || 0) }, 0))}
                  </span>
                </div>
              </div>
            )}

            {(selected.tally_entered_by || canMarkEntered) && (
              <div className="flex items-center justify-between pt-3 border-t border-gray-100">
                <span className="text-xs font-semibold text-gray-500">Entered in Tally</span>
                <EnteredMark
                  entered={!!selected.tally_entered_by}
                  enteredByName={enteredNames[selected.tally_entered_by]}
                  enteredAt={selected.tally_entered_at}
                  canToggle={canMarkEntered}
                  canUnenter={selected.tally_entered_by === profile.id || isSysAdmin}
                  busy={enteringId === selected.id}
                  onToggle={function () { toggleContractEntered(selected.id) }}
                />
              </div>
            )}

            {(selected.pdf_link || selected.ppt_link) && (
              <div className="flex gap-3">
                {selected.pdf_link && (
                  <a href={selected.pdf_link} target="_blank" rel="noreferrer" className="text-xs font-semibold text-indigo-600 hover:text-indigo-800">
                    {selected.department === 'Catering' ? 'View menu PDF' : 'View contract PDF'} ↗
                  </a>
                )}
                {selected.ppt_link && <a href={selected.ppt_link} target="_blank" rel="noreferrer" className="text-xs font-semibold text-indigo-600 hover:text-indigo-800">View PPT ↗</a>}
              </div>
            )}

            {/* Add-on Decor / Add-on Ent — the matched standalone Decor and/or
                Entertainment contract(s) for this same guest+venue (see the
                consolidation pass above), folded in here rather than shown as
                their own separate top-level rows. Package is read from each
                contract's OWN total — independently of this Venue contract's
                own Decor amount/Entertainment amount fields above, which are
                a different, earlier-set split field on this contract, not a
                mirror of the standalone one. They should normally agree (same
                real booking); showing both lets a mismatch actually surface
                instead of silently overwriting one with the other. Placed
                before the Balance box so the add-on contracts themselves are
                visible before the pooled numbers that fold them in. */}
            {hasAddons && ['Decor', 'Entertainment'].map(function (dept) {
              return (selectedAddons[dept] || []).map(function (g) {
                var a = g.rows[0]
                // total_amount_paise is the "Total Deal Amount" LMS itself
                // shows for this contract -- preferred whenever it's set.
                // net_amount_paise is only a fallback for the rare contract
                // where total_amount_paise is genuinely 0 (no Deal Amount
                // entered at all); it's LMS's own cash+bank+tax composite,
                // already mixing a hidden-scale cash figure with full-scale
                // ones, so it isn't eligible for the ×2 reveal below.
                var pkgFromTotal = a.total_amount_paise > 0
                var pkgRaw = pkgFromTotal ? a.total_amount_paise : a.net_amount_paise
                var pkg = pkgFromTotal && pkgX2 && !a.lms_full_value ? pkgRaw * 2 : pkgRaw
                return (
                  <div key={dept + a.id} className="rounded-lg border border-slate-200 overflow-hidden">
                    <div className="flex items-center justify-between gap-3 px-3 py-2 bg-slate-50 border-b border-slate-200">
                      <span className="inline-flex items-center gap-2">
                        <Badge color={dept === 'Decor' ? 'purple' : 'pink'}>Add-on &middot; {dept === 'Entertainment' ? 'Ent' : dept}</Badge>
                        <span className="font-mono text-xs text-slate-600">#{a.contract_no}</span>
                      </span>
                      <span className="inline-flex items-center gap-2">
                        {(a.tally_entered_by || canMarkEntered) && (
                          <EnteredMark
                            entered={!!a.tally_entered_by}
                            enteredByName={enteredNames[a.tally_entered_by]}
                            enteredAt={a.tally_entered_at}
                            canToggle={canMarkEntered}
                            canUnenter={a.tally_entered_by === profile.id || isSysAdmin}
                            busy={enteringId === a.id}
                            onToggle={function () { toggleContractEntered(a.id) }}
                          />
                        )}
                        {/* Only a manual link (fn_link_addon_contract) is ever
                            reversible here -- an automatic guest+venue+date
                            match has no row to clear, it just stops matching
                            the moment one of those fields changes. */}
                        {canLinkAddon && a.manual_addon_contract_no === selected.contract_no && a.manual_addon_department === selected.department && (
                          <button type="button" disabled={unlinkingAddon}
                            onClick={function () { unlinkAddon(a.id) }}
                            className="text-[11px] font-semibold text-slate-400 hover:text-red-600 disabled:opacity-50 transition-colors">
                            Unlink
                          </button>
                        )}
                      </span>
                    </div>
                    <div className="px-3 py-2.5 space-y-1">
                      {[
                        ['Contract date', a.contract_date ? formatDate(a.contract_date) : null],
                        ['Function date', a.function_date ? formatDate(a.function_date) : null],
                        ['Session', a.session],
                        ['Venue type', venueTypeLabel(a.contract_type)],
                        ['Priority', a.priority],
                        ['Salesperson', salespersonOf(a)],
                        [pkgFromTotal ? (
                          <>Package<button type="button"
                            title={pkgX2 ? 'Showing true package amount — click to hide' : 'Show true package amount'}
                            onClick={function (e) { e.stopPropagation(); setPkgX2(function (v) { return !v }) }}
                            className={'ml-1.5 inline-block w-2 h-2 align-middle rounded-full transition-colors ' + (pkgX2 ? 'bg-amber-400' : 'bg-slate-200 opacity-25 hover:opacity-50')} /></>
                        // pkg itself can be a real, deliberate 0 (a contract
                        // genuinely written up with no package value) -- only
                        // hide the row when there's no figure at all to show.
                        ) : 'Package', pkg != null ? formatPaise(pkg) : null],
                      ].filter(function (row) { return row[1] != null && row[1] !== '' }).map(function (row, ri) {
                        return (
                          <div key={ri} className="flex justify-between gap-3 text-xs">
                            <span className="text-gray-500">{row[0]}</span>
                            <span className="font-medium text-gray-800 text-right">{row[1]}</span>
                          </div>
                        )
                      })}
                      {isAdmin && (function () {
                        // Live, reconciled per-contract figure (see the
                        // liveBalance effect above) in place of the stale
                        // LMS-synced balance_amount this used to read --
                        // same reasoning as the list's own Balance column
                        // (reconciledDueDisplay's own note).
                        var addonLb = addonLiveBalances[dept + '|' + a.contract_no]
                        var disp = reconciledDueDisplay(addonLb)
                        return (
                          <div className="flex justify-between gap-3 text-xs pt-1 border-t border-gray-100">
                            <span className="text-gray-500">Balance</span>
                            {disp ? (
                              disp.settled ? (
                                <span className="font-bold text-emerald-600">{formatPaise(0)} <span className="font-semibold opacity-80">settled</span></span>
                              ) : (
                                <span className={'font-bold ' + (disp.label === 'due' ? 'text-red-600' : 'text-emerald-600')}>
                                  {formatPaise(disp.amountPaise)} <span className="font-semibold opacity-80">{disp.label}</span>
                                </span>
                              )
                            ) : <span className="text-gray-300">—</span>}
                          </div>
                        )
                      })()}
                      {a.pdf_link && (
                        <div className="pt-1">
                          <a href={a.pdf_link} target="_blank" rel="noreferrer" className="text-xs font-semibold text-indigo-600 hover:text-indigo-800">View contract PDF ↗</a>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            })}

            {/* Linked Venue — every OTHER genuinely separate real Venue
                contract manually linked to this one (fn_link_venue_contracts,
                see the fold pass in ContractList.jsx), not an add-on under
                it. Same card shape as the Add-on Decor/Ent cards above, with
                that contract's own Venue fields instead (it can be, and
                often is, an entirely different venue). One card per linked
                secondary -- a primary can now have any number of them. */}
            {selectedLinkedVenues.map(function (linkedVenue) { return (function () {
              var a = linkedVenue.rows[0]
              var pkgFromTotal = a.total_amount_paise > 0
              var pkgRaw = pkgFromTotal ? a.total_amount_paise : a.net_amount_paise
              var pkg = pkgFromTotal && pkgX2 && !a.lms_full_value ? pkgRaw * 2 : pkgRaw
              return (
                <div key={linkedVenue.key} className="rounded-lg border border-slate-200 overflow-hidden">
                  <div className="flex items-center justify-between gap-3 px-3 py-2 bg-slate-50 border-b border-slate-200">
                    <span className="inline-flex items-center gap-2">
                      <Badge color="blue">Linked Venue</Badge>
                      <span className="font-mono text-xs text-slate-600">#{a.contract_no}</span>
                    </span>
                    <span className="inline-flex items-center gap-2">
                      {(a.tally_entered_by || canMarkEntered) && (
                        <EnteredMark
                          entered={!!a.tally_entered_by}
                          enteredByName={enteredNames[a.tally_entered_by]}
                          enteredAt={a.tally_entered_at}
                          canToggle={canMarkEntered}
                          canUnenter={a.tally_entered_by === profile.id || isSysAdmin}
                          busy={enteringId === a.id}
                          onToggle={function () { toggleContractEntered(a.id) }}
                        />
                      )}
                      {canLinkAddon && (
                        <button type="button" disabled={unlinkingAddon}
                          onClick={function () { unlinkVenueLink(a.id) }}
                          className="text-[11px] font-semibold text-slate-400 hover:text-red-600 disabled:opacity-50 transition-colors">
                          Unlink
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="px-3 py-2.5 space-y-1">
                    {[
                      ['Venue', a.venue_name ? (venueMap[a.venue_name] ? (venueMap[a.venue_name] + ' — ' + a.venue_name) : a.venue_name) : null],
                      ['Contract date', a.contract_date ? formatDate(a.contract_date) : null],
                      ['Function date', a.function_date ? formatDate(a.function_date) : null],
                      ['Session', a.session],
                      ['Venue type', venueTypeLabel(a.contract_type)],
                      ['Catering', a.catering],
                      ['Total plates', a.total_plates],
                      ['Pax', a.pax != null ? a.pax : (a.total_plates != null && a.complementary_plates != null ? a.total_plates - a.complementary_plates : null)],
                      ['Extra', a.complementary_plates],
                      ['Venue rental', a.venue_rental_paise != null ? formatPaise(a.venue_rental_paise) : null],
                      ['Venue + Menu', a.venue_menu_paise != null ? formatPaise(a.venue_menu_paise) : null],
                      ['Decor amount', a.decor_amount_paise > 0 ? formatPaise(a.decor_amount_paise) : null],
                      ['Entertainment amount', a.entertainment_amount_paise > 0 ? formatPaise(a.entertainment_amount_paise) : null],
                      ['Priority', a.priority],
                      ['Salesperson', salespersonOf(a)],
                      [pkgFromTotal ? (
                        <>Package<button type="button"
                          title={pkgX2 ? 'Showing true package amount — click to hide' : 'Show true package amount'}
                          onClick={function (e) { e.stopPropagation(); setPkgX2(function (v) { return !v }) }}
                          className={'ml-1.5 inline-block w-2 h-2 align-middle rounded-full transition-colors ' + (pkgX2 ? 'bg-amber-400' : 'bg-slate-200 opacity-25 hover:opacity-50')} /></>
                      ) : 'Package', pkg != null ? formatPaise(pkg) : null],
                    ].filter(function (row) { return row[1] != null && row[1] !== '' }).map(function (row, ri) {
                      return (
                        <div key={ri} className="flex justify-between gap-3 text-xs">
                          <span className="text-gray-500">{row[0]}</span>
                          <span className="font-medium text-gray-800 text-right">{row[1]}</span>
                        </div>
                      )
                    })}
                    {isAdmin && (function () {
                      var linkedLb = addonLiveBalances['Venue|' + a.contract_no]
                      var disp = reconciledDueDisplay(linkedLb)
                      return (
                        <div className="flex justify-between gap-3 text-xs pt-1 border-t border-gray-100">
                          <span className="text-gray-500">Balance</span>
                          {disp ? (
                            disp.settled ? (
                              <span className="font-bold text-emerald-600">{formatPaise(0)} <span className="font-semibold opacity-80">settled</span></span>
                            ) : (
                              <span className={'font-bold ' + (disp.label === 'due' ? 'text-red-600' : 'text-emerald-600')}>
                                {formatPaise(disp.amountPaise)} <span className="font-semibold opacity-80">{disp.label}</span>
                              </span>
                            )
                          ) : <span className="text-gray-300">—</span>}
                        </div>
                      )
                    })()}
                    {a.pdf_link && (
                      <div className="pt-1">
                        <a href={a.pdf_link} target="_blank" rel="noreferrer" className="text-xs font-semibold text-indigo-600 hover:text-indigo-800">View contract PDF ↗</a>
                      </div>
                    )}
                  </div>
                </div>
              )
            })() })}

            {/* Function Add-ons — simple line-item charges tagged to one
                specific function via Events.jsx (not a whole separate Decor/
                Entertainment contract, so no balance/unlink of its own).
                Read-only here; add/edit/delete lives only in Events.jsx.
                Their total (functionAddonsTotalPaise, computed once near the
                functionAddons state declaration) already folds into Total
                Deal below and into the Settled badge above the Balance box:
                nothing has ever been collected against a Function Add-on
                specifically, so its whole amount is always still due. */}
            {functionAddons.length > 0 && (
              <div className="rounded-lg border border-slate-200 overflow-hidden">
                <div className="flex items-center justify-between gap-3 px-3 py-2 bg-slate-50 border-b border-slate-200">
                  <span className="inline-flex items-center gap-2">
                    <Badge color="indigo">Function Add-ons</Badge>
                    <span className="text-xs text-slate-500">{functionAddons.length}</span>
                  </span>
                  <span className="text-xs font-bold text-gray-800">{formatPaise(functionAddonsTotalPaise)}</span>
                </div>
                <div className="px-3 py-2.5 space-y-2">
                  {functionAddons.map(function (a) {
                    return (
                      <div key={a.id} className="text-xs">
                        <div className="flex justify-between gap-3">
                          <span className="font-medium text-gray-800">{a.name}</span>
                          <span className="font-semibold text-gray-900 shrink-0">{formatPaise(a.amount_paise)}</span>
                        </div>
                        <div className="flex justify-between gap-3 text-gray-500 mt-0.5">
                          <span>{a.qty} × {formatPaise(a.rate_paise)}{a.events && a.events.event_name ? ' — ' + a.events.event_name : ''}</span>
                        </div>
                        {a.description && <p className="text-gray-400 mt-0.5">{a.description}</p>}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* The real, reconciled balance — every function under this
                contract pooled together and LMS's own payment history
                folded in, the same numbers "Show financials" shows in full
                below — not events.balance_received/balance_bank/balance_amount,
                which are only ever whatever LMS last synced onto this one
                row and go stale the moment a resync replaces it or someone
                collects straight into LMS. */}
            {isAdmin && (
              <div className="bg-gray-50 rounded-lg p-3 space-y-1.5">
                <div className="flex items-center justify-between mb-1">
                  <p className="text-xs font-bold text-gray-500 uppercase tracking-wide">Balance</p>
                  {liveBalance && !!(reconcileFunctionAddons(liveBalance, functionAddonsTotalPaise) || {}).settled && (
                    <span className="inline-flex items-center text-[10.5px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full uppercase tracking-wide">Settled</span>
                  )}
                </div>
                {liveBalanceLoading || !liveBalance ? (
                  <p className="text-xs text-gray-400">{liveBalanceLoading ? 'Loading…' : 'Not available'}</p>
                ) : (function () {
                  // functionAddonsTotalPaise: computed once near the
                  // functionAddons state declaration (also feeds the Settled
                  // badge above) -- added at face value both into the
                  // displayed Total Deal and into trueTotalDealPaise below,
                  // same as every other figure that already is true-scale
                  // going in.
                  // Same package figure as each Add-on card's own (total_amount_paise,
                  // falling back to net_amount_paise only when total is genuinely 0 --
                  // see the Add-on card above for why), summed across however many
                  // Decor/Entertainment add-ons matched this Venue contract. pkgX2
                  // shared with the Add-on cards' own reveal toggle so the two stay
                  // in sync rather than needing a second click to line up.
                  // tax only folded in when the package itself came from
                  // total_amount_paise -- net_amount_paise is already LMS's
                  // own cash+bank+tax composite (see the Add-on card above),
                  // so adding tax_amount_paise on top of that would double it.
                  function addonPkgTax(dept) {
                    var list = (selectedAddons && selectedAddons[dept]) || []
                    var pkg = 0, tax = 0
                    list.forEach(function (g) {
                      var a = g.rows[0]
                      var pkgFromTotal = a.total_amount_paise > 0
                      var pkgRaw = pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)
                      pkg += pkgFromTotal && pkgX2 && !a.lms_full_value ? pkgRaw * 2 : pkgRaw
                      if (pkgFromTotal) tax += Number(a.tax_amount_paise || 0)
                    })
                    return { pkg: pkg, tax: tax }
                  }
                  var venuePkg = Number(selected.total_amount_paise || 0)
                  var venueTax = Number(selected.tax_amount_paise || 0)
                  var decor = addonPkgTax('Decor')
                  var ent = addonPkgTax('Entertainment')
                  var hasDecorAddon = ((selectedAddons && selectedAddons.Decor) || []).length > 0
                  var hasEntAddon = ((selectedAddons && selectedAddons.Entertainment) || []).length > 0
                  // Same masked/pkgX2-aware shape as decor/ent above, for
                  // every linked Venue sibling's own package -- distinct from
                  // linkedTrue below, which is always fully revealed and
                  // only ever feeds the Surplus math. One entry per linked
                  // secondary.
                  var linkedDispList = selectedLinkedVenues.map(function (lv) {
                    var a = lv.rows[0]
                    var pkgFromTotal = a.total_amount_paise > 0
                    var pkgRaw = pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)
                    var pkg = pkgFromTotal && pkgX2 && !a.lms_full_value ? pkgRaw * 2 : pkgRaw
                    return { contractNo: a.contract_no, pkg: pkg, tax: pkgFromTotal ? Number(a.tax_amount_paise || 0) : 0 }
                  })
                  // Tax is an agreed-bank item, not its own collection channel
                  // -- clubbed into Pending bank here rather than shown as a
                  // separate Pending tax line (effective agreed bank = agreed
                  // bank + agreed tax, per the user's own framing).
                  // Same reconcileFunctionAddons the list/print/Settled badge
                  // all use now -- cash is brought back to masked (÷10) scale
                  // for display only, same as liveBalance.collected_cash_paise
                  // right below.
                  var addonsCalc = reconcileFunctionAddons(liveBalance, functionAddonsTotalPaise)
                  var pendingCash = addonsCalc.pendingCashPaise / 10
                  var pendingBank = addonsCalc.pendingBankPaise
                  var addonsDuePaise = addonsCalc.addonDuePaise
                  var totalPendingPaise = addonsCalc.totalPendingPaise
                  // What finance actually means by "the LMS package" is this
                  // package+tax total, not LMS's own agreed_cash/agreed_bank
                  // fields that pending_cash/bank_paise above are settled
                  // against -- those can quietly drift from the package (an
                  // LMS-side edit to one and not the other), so a real contract
                  // was seen fully "Settled" against agreed_cash/bank while
                  // still having collected far more than this package total.
                  // Surplus can't be read off venuePkg/decor.pkg/ent.pkg and
                  // collected_cash_paise directly -- those mix whatever scale
                  // each line happens to be shown at (venuePkg masked ÷2,
                  // decor/ent only ×2'd when the
                  // pkgX2 toggle is on, collected_cash_paise always masked ÷10),
                  // so subtracting them produced a number that was neither the
                  // masked nor the true surplus -- confirmed live, it didn't
                  // match the real figure once cash and package happened to be
                  // masked by two different factors. Surplus is always computed
                  // fully revealed instead, independent of what the lines above
                  // it are showing.
                  // *2 per row (not a blanket multiplier after summing) --
                  // UNLESS that row's own lms_full_value says it was already
                  // entered at full value, same exception addonPkgTax/the
                  // print export apply.
                  var decorTrue = (function () {
                    var list = (selectedAddons && selectedAddons.Decor) || []
                    var pkg = 0, tax = 0
                    list.forEach(function (g) {
                      var a = g.rows[0]
                      var pkgFromTotal = a.total_amount_paise > 0
                      pkg += (pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)) * (a.lms_full_value ? 1 : 2)
                      if (pkgFromTotal) tax += Number(a.tax_amount_paise || 0)
                    })
                    return { pkg: pkg, tax: tax }
                  })()
                  var entTrue = (function () {
                    var list = (selectedAddons && selectedAddons.Entertainment) || []
                    var pkg = 0, tax = 0
                    list.forEach(function (g) {
                      var a = g.rows[0]
                      var pkgFromTotal = a.total_amount_paise > 0
                      pkg += (pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)) * (a.lms_full_value ? 1 : 2)
                      if (pkgFromTotal) tax += Number(a.tax_amount_paise || 0)
                    })
                    return { pkg: pkg, tax: tax }
                  })()
                  // Every linked Venue sibling's own package pools into the
                  // deal total the same way the print export already does
                  // (totalDealPaise there) -- without this, liveBalance
                  // above (which DOES already pool its collections, see the
                  // balance effect) made it look like money had been
                  // collected with nothing to show for it, a false "Surplus"
                  // warning the moment a linked contract had any money in.
                  var linkedTrue = selectedLinkedVenues.reduce(function (acc, lv) {
                    var a = lv.rows[0]
                    var pkgFromTotal = a.total_amount_paise > 0
                    var pkg = (pkgFromTotal ? a.total_amount_paise : (a.net_amount_paise || 0)) * (a.lms_full_value ? 1 : 2)
                    var tax = pkgFromTotal ? Number(a.tax_amount_paise || 0) : 0
                    return { pkg: acc.pkg + pkg, tax: acc.tax + tax }
                  }, { pkg: 0, tax: 0 })
                  var trueTotalDealPaise = (venuePkg * (selected.lms_full_value ? 1 : 2)) + venueTax + decorTrue.pkg + decorTrue.tax + entTrue.pkg + entTrue.tax + linkedTrue.pkg + linkedTrue.tax + functionAddonsTotalPaise
                  var trueTotalCollectedPaise = Number(liveBalance.collected_cash_paise || 0) * 10 + Number(liveBalance.collected_bank_paise || 0)
                  var surplusVsPackage = trueTotalCollectedPaise > trueTotalDealPaise ? trueTotalCollectedPaise - trueTotalDealPaise : 0
                  function pkgCell(pkg, tax) {
                    if (tax > 0) {
                      return (
                        <span className="font-medium text-gray-800 text-right">
                          {formatPaise(pkg)} <span className="text-gray-400 font-normal">+</span> {formatPaise(tax)}<span className="text-gray-400 font-normal text-[11px]"> tax</span> <span className="text-gray-400 font-normal">=</span> <span className="font-bold text-gray-900">{formatPaise(pkg + tax)}</span>
                        </span>
                      )
                    }
                    return <span className="font-medium text-gray-800">{formatPaise(pkg)}</span>
                  }
                  return (
                    <>
                      {/* "Venue Contract package" by name only when this really
                          is one — hasDecorAddon/hasEntAddon can only be true on
                          a Venue contract (see the consolidation pass above),
                          but this same box also renders for a standalone
                          Decor/Entertainment/Catering contract opened directly,
                          where that label would be wrong. */}
                      <div className="flex justify-between"><span className="text-gray-500">{selected.department === 'Venue' ? 'Venue Contract package' : selected.department + ' Contract package'}</span>{pkgCell(venuePkg, venueTax)}</div>
                      {hasDecorAddon && (
                        <div className="flex justify-between"><span className="text-gray-500">Add-on Decor package</span>{pkgCell(decor.pkg, decor.tax)}</div>
                      )}
                      {hasEntAddon && (
                        <div className="flex justify-between"><span className="text-gray-500">Add-on Entertainment package</span>{pkgCell(ent.pkg, ent.tax)}</div>
                      )}
                      {linkedDispList.map(function (ld) {
                        return (
                          <div key={ld.contractNo} className="flex justify-between"><span className="text-gray-500">Linked Venue package (#{ld.contractNo})</span>{pkgCell(ld.pkg, ld.tax)}</div>
                        )
                      })}
                      {functionAddonsTotalPaise !== 0 && (
                        <div className="flex justify-between"><span className="text-gray-500">Function Add-ons ({functionAddons.length})</span><span className="font-medium text-gray-800">{formatPaise(functionAddonsTotalPaise)}</span></div>
                      )}
                      {(hasDecorAddon || hasEntAddon || linkedDispList.length > 0 || functionAddonsTotalPaise !== 0) && (
                        <div className="flex justify-between pt-1 border-t border-gray-200">
                          <span className="text-gray-700 font-semibold">Total Deal</span>
                          <span className="font-bold text-gray-900">{formatPaise(venuePkg + venueTax + decor.pkg + decor.tax + ent.pkg + ent.tax + linkedDispList.reduce(function (s, ld) { return s + ld.pkg + ld.tax }, 0) + functionAddonsTotalPaise)}</span>
                        </div>
                      )}
                      <div className="flex justify-between pt-1 border-t border-gray-200"><span className="text-gray-500">Advance received — cash</span><span className="font-medium text-gray-800">{formatPaise(liveBalance.collected_cash_paise)}</span></div>
                      <div className="flex justify-between"><span className="text-gray-500">Advance received — bank</span><span className="font-medium text-gray-800">{formatPaise(liveBalance.collected_bank_paise)}</span></div>
                      {extraPlateCollected && (extraPlateCollected.cash > 0 || extraPlateCollected.bank > 0) && (
                        <div className="flex justify-between gap-3 text-[11px] text-gray-400">
                          <span>↳ incl. Extra plates collected</span>
                          <span className="text-right">
                            {[
                              extraPlateCollected.cash > 0 ? formatPaise(extraPlateCollected.cash) + ' cash' : null,
                              extraPlateCollected.bank > 0 ? formatPaise(extraPlateCollected.bank) + ' bank' : null,
                            ].filter(Boolean).join(' + ')}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between pt-1 border-t border-gray-200">
                        <span className="text-gray-500">Pending — cash</span>
                        <span className={"font-bold " + (pendingCash > 0 ? "text-red-600" : "text-green-600")}>{formatPaise(pendingCash > 0 ? pendingCash : 0)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-500">Pending — bank</span>
                        <span className={"font-bold " + (pendingBank > 0 ? "text-red-600" : "text-green-600")}>{formatPaise(pendingBank > 0 ? pendingBank : 0)}</span>
                      </div>
                      {/* A Function Add-on has no collection flow of its own
                          (no way yet to record money against it specifically),
                          shown as its own line, not folded into Pending — cash
                          above (that figure is shown at whatever scale LMS's
                          own pending_cash_paise naturally comes in, while this
                          is always true/face-value paise; summing the two
                          would mix scales the same way this file's own Surplus
                          comment above already warns against) -- but a real
                          over-collection still counts toward it regardless of
                          scale (liveBalance.pending_cash_paise *10 to get back
                          to true paise, the only pending figure
                          settleAcrossChannels ever lets go negative -- see the
                          print statement's isSettled for the live example this
                          was confirmed against). */}
                      {functionAddonsTotalPaise > 0 && (
                        <div className="flex justify-between">
                          <span className="text-gray-500">Pending — Function Add-ons</span>
                          <span className={"font-bold " + (addonsDuePaise > 0 ? "text-red-600" : "text-green-600")}>{formatPaise(addonsDuePaise)}</span>
                        </div>
                      )}
                      {/* All three pending lines above summed -- each is
                          individually clamped to 0 first (same as each line's
                          own display), so a genuine over-collection on one
                          channel never offsets a real due amount on another
                          here (that's what Surplus below is for instead). */}
                      <div className="flex justify-between pt-1 border-t border-gray-200">
                        <span className="text-gray-700 font-semibold">Total Pending</span>
                        <span className={"font-bold " + (totalPendingPaise > 0 ? "text-red-600" : "text-green-600")}>{formatPaise(totalPendingPaise)}</span>
                      </div>
                      {/* Real cash+bank collected beyond this package's own
                          total -- not folded into "Pending — cash" as a green
                          number (that line settles against LMS's separate
                          agreed_cash/agreed_bank fields, which can drift from
                          the package shown above), so finance notices and goes
                          back to correct the LMS contract. */}
                      {surplusVsPackage > 0 && (
                        <div className="flex justify-between pt-1 border-t border-amber-200">
                          <span className="text-amber-700 font-semibold">Surplus (over LMS total)</span>
                          <span className="font-bold text-amber-700">{formatPaise(surplusVsPackage)}</span>
                        </div>
                      )}
                    </>
                  )
                })()}
              </div>
            )}

            {/* Showing up here at all means this Decor/Entertainment contract
                isn't currently folded under any Venue contract as an add-on
                (one that is never gets its own card in the list -- see the
                grouping pass above) -- a manual link points at a Venue
                contract that isn't in view right now (e.g. aged past the
                list's date floor). Linking itself happens from the list's
                own checkbox "Merge selected" now (submitMergeSelected) --
                this is Unlink only. */}
            {canLinkAddon && (selected.department === 'Decor' || selected.department === 'Entertainment') && selected.manual_addon_contract_no && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-lg p-4 space-y-2">
                <p className="text-xs text-indigo-700">
                  Manually linked to {selected.manual_addon_department || 'Venue'} contract #{selected.manual_addon_contract_no} — not showing here because that contract isn't in the current list (check its own date range/filters).
                </p>
                <button type="button" disabled={unlinkingAddon}
                  onClick={function () { unlinkAddon(selected.id) }}
                  className="w-full py-2 text-sm font-semibold text-indigo-700 bg-white border border-indigo-200 rounded-lg hover:bg-indigo-100 disabled:opacity-50 transition-colors">
                  {unlinkingAddon ? 'Unlinking…' : 'Unlink'}
                </button>
              </div>
            )}

            {/* One disclosure, one list: past collections (whatever LMS has
                on record, collected outside Ambria Ops entirely) sit right
                above the new ones (collected through this app's own wallet,
                deduped across any LMS resync duplicates — see
                EventLedger._buildContractGroup) instead of behind two
                separate toggles a reader had to find and open one at a time. */}
            {isAdmin && (
              <div>
                <button type="button"
                  onClick={function () { setShowFinancials(!showFinancials) }}
                  className="text-xs text-gray-400 hover:text-gray-600 transition-colors">
                  {showFinancials ? '− Hide financials' : '+ Show financials'}
                </button>
                {showFinancials && (
                  <div className="mt-3">
                    {/* EventLedger's own Transactions tab now folds in LMS's
                        payment history alongside Ambria Ops' own wallet
                        collections — one list, one place, markable the same
                        way — so there's nothing left to render here. */}
                    <EventLedger profile={profile} eventId={selected.id} extraEventIds={extraEventIdsForLedger} />
                  </div>
                )}
              </div>
            )}

          </div>
          )
        })()}
      </Modal>
    </div>
  )
}

export default ContractList
