import { supabase } from './supabase'
import { deptOrder } from './ui'
import { isLmsRowCancelled } from './contractBalance'

// Shared by every "For a function?" cost/collection entry point (Expense,
// Decor Var Cost, GV, Wallet Collect) so a fix to the grouping or the
// contract-pooling logic only has to be made once.

export var FUNC_PICKER_COLS = 'id, event_name, function_date, venue_name, location, session, client_name, department, contract_no, created_user_name, total_amount_paise, net_amount_paise, agreed_cash_paise, lms_full_value'

// One evening at one venue is booked as up to four contracts — one per
// department — and every one of them carries the same client, venue and
// session. This key folds those rows into one function so the picker lists
// the evening once, with departments riding along as chips, instead of
// repeating it once per department.
export function funcKeyOf(r) {
  return [r.client_name || '', r.venue_name || '', r.session || '', (r.event_name || '').trim().toLowerCase()].join('|')
}

export function groupFunctions(rows) {
  var byKey = {}
  var order = []
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i]
    var k = funcKeyOf(r)
    if (!byKey[k]) {
      byKey[k] = {
        key: k,
        label: r.event_name + (r.client_name ? ' — ' + r.client_name : '') + ' · ' + (r.venue_name || '') + (r.session ? ' · ' + r.session : ''),
        contracts: [],
      }
      order.push(k)
    }
    byKey[k].contracts.push(r)
  }
  order.forEach(function (k) {
    byKey[k].contracts.sort(function (a, b) { return deptOrder(a.department) - deptOrder(b.department) })
  })
  return order.map(function (k) { return byKey[k] })
}

// A real LMS contract can run more than one function — Mehndi, Sangeet, the
// Wedding itself — on the same day or across several. Two function-groups
// belong to the same contract when any of their department rows share a
// (contract_no, department) pair: that pair is what's stable across a
// department's own functions under one booking. contract_no alone isn't
// enough to key on — LMS numbers each department's contracts in its own
// independent sequence, so it can collide across two unrelated bookings in
// different departments (same gotcha EventLedger.jsx's selectGroup works
// around). This is a plain union-find over the function groups.
export function buildContractBuckets(rows) {
  var funcGroups = groupFunctions(rows)
  var parent = funcGroups.map(function (_, i) { return i })
  function find(i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i] } return i }
  function union(a, b) { var ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb }

  var seenPair = {}
  funcGroups.forEach(function (g, idx) {
    g.contracts.forEach(function (c) {
      if (!c.contract_no) return
      var pairKey = c.contract_no + '|' + c.department
      if (Object.prototype.hasOwnProperty.call(seenPair, pairKey)) union(idx, seenPair[pairKey])
      else seenPair[pairKey] = idx
    })
  })

  var buckets = {}
  funcGroups.forEach(function (g, idx) {
    var root = find(idx)
    if (!buckets[root]) buckets[root] = []
    buckets[root].push(g)
  })

  return Object.keys(buckets).map(function (root) {
    var funcs = buckets[root].slice().sort(function (a, b) {
      return new Date(a.contracts[0].function_date || 0) - new Date(b.contracts[0].function_date || 0)
    })
    var primary = funcs[0].contracts[0]
    return {
      isContract: funcs.length > 1,
      key: funcs.length > 1 ? 'contract:' + funcs.map(function (f) { return f.key }).join('~') : funcs[0].key,
      functions: funcs,
      clientName: primary.client_name,
      venueName: primary.venue_name,
      location: primary.location,
    }
  })
}

// Collecting a payment is scoped to one department's contract, not a whole
// evening — Decor and Catering carry separate agreed amounts and separate
// balances even when booked for the same function, so (unlike
// buildContractBuckets, built for a cost entry's department-agnostic
// traceability tag) rows here are never merged across departments. Each row
// is its own function; rows sharing a (contract_no, department) pair — the
// one real LMS contract run across more than one date — pool into one
// bucket.
export function buildDeptContractBuckets(rows) {
  var byPairKey = {}
  var order = []
  rows.forEach(function (r) {
    var k = r.contract_no ? (r.contract_no + '|' + r.department) : ('solo:' + r.id)
    if (!byPairKey[k]) { byPairKey[k] = []; order.push(k) }
    byPairKey[k].push(r)
  })
  return order.map(function (k) {
    var group = byPairKey[k].slice().sort(function (a, b) {
      return new Date(a.function_date || 0) - new Date(b.function_date || 0)
    })
    var primary = group[0]
    return {
      isContract: group.length > 1,
      key: 'dept:' + k,
      functions: group,
      clientName: primary.client_name,
      venueName: primary.venue_name,
      department: primary.department,
    }
  })
}

// An LMS resync mints a new event row for the same function rather than
// updating the old one in place, marking the old one lms_cancelled_at — so
// one real function can appear as several rows sharing a contract_no. pool
// is always scoped to one contract_no + department already (see this
// function's own callers), so this just picks the one row that should
// represent the whole contract: the live (not cancelled) one, or among
// equally-(non-)cancelled rows the highest id, since ids increase with sync
// order here. (Mirrors contractBalance.js's pickOneCanonical — kept as its
// own copy rather than a shared import since the two screens' balance math
// must each be verified against its own call site; change one, check the
// other still matches.)
function pickOneCanonical(rows) {
  var best = null
  rows.forEach(function (e) {
    var eLive = !e.lms_cancelled_at
    var bestLive = best && !best.lms_cancelled_at
    if (!best || (eLive && !bestLive) || (eLive === bestLive && Number(e.id) > Number(best.id))) best = e
  })
  return best
}

// Each channel settles its OWN target first -- cash collected against agreed
// cash, bank collected against agreed bank -- and only genuine surplus (money
// collected on a channel beyond what that channel's own target needed) spills
// over to help a shortfall elsewhere, cash-surplus/bank-surplus pooled and
// applied bank-then-tax, same priority order as before.
//
// Replaces an earlier version that pooled EVERYTHING collected (cash + bank)
// into one total and always drained it into the cash target first, regardless
// of which channel the money actually came in on -- confirmed live on Decor
// contract #00313 (agreed cash ₹4,25,000 / bank ₹1,50,000 / tax ₹27,000):
// ₹2,00,000 cash + ₹1,77,000 genuinely bank-tagged collections left Bank+Tax
// showing 100% pending, because the cash-first drain swallowed the real bank
// money into covering the cash shortfall before bank ever got a look at its
// own target, even though bank had actually been paid in full. Own-channel-
// first now correctly reads Bank ₹0 / Cash ₹2,25,000 (same ₹2,25,000 total
// still owed either way). (Mirrors contractBalance.js's settleAcrossChannels
// -- kept as its own copy, same reason as pickOneCanonical above. Change one,
// change the other.)
function settleAcrossChannels(agreedCash, collCash, agreedBank, collBank, tax) {
  var cashApplied = Math.min(Math.max(0, collCash), Math.max(0, agreedCash))
  var cashSurplus = Math.max(0, collCash) - cashApplied
  var pendingCash = agreedCash - cashApplied

  var collBankHidden = Math.round(collBank / 10)
  var bankNeedHidden = Math.round(agreedBank / 10)
  var bankAppliedHidden = Math.min(Math.max(0, collBankHidden), Math.max(0, bankNeedHidden))
  var bankSurplusHidden = Math.max(0, collBankHidden) - bankAppliedHidden
  var pendingBank = agreedBank - bankAppliedHidden * 10

  var pool = cashSurplus + bankSurplusHidden

  var bankDeficitHidden = Math.max(0, Math.round(pendingBank / 10))
  var bankCoverHidden = Math.min(pool, bankDeficitHidden)
  pool -= bankCoverHidden
  pendingBank -= bankCoverHidden * 10

  var taxNeedHidden = Math.round(tax / 10)
  var taxAppliedHidden = Math.min(pool, Math.max(0, taxNeedHidden))
  pool -= taxAppliedHidden
  var pendingTax = tax - taxAppliedHidden * 10

  pendingCash -= pool
  return { pending_cash_paise: pendingCash, pending_bank_paise: pendingBank, pending_tax_paise: pendingTax }
}

// LMS's own synced agreed_cash_paise ("cash_part") isn't reliable -- confirmed
// live on Entertainment contract #00107: Total Package is cash + bank only
// (tax is never inside it, per how every contract here is actually agreed),
// but LMS's cash_part field had tax subtracted out of it too (cash_part =
// package - bank - tax instead of package - bank), understating the real cash
// owed by exactly the tax amount. agreed_bank_paise/tax_amount_paise are
// trusted as-is (no evidence either is wrong); cash is instead derived as
// whatever's left of the package once bank is accounted for, matching how
// the deal is actually structured everywhere else in this app (package =
// cash + bank, tax always additional on top -- see settleAcrossChannels).
// (Mirrors contractBalance.js's deriveAgreedCash -- kept as its own copy,
// same reason as pickOneCanonical above. Change one, change the other.)
// total_amount_paise needs *2 to reveal LMS's own half-value package habit,
// UNLESS lms_full_value says this specific contract was already entered at
// full value (synced from LMS's per-department "factor_0" indicator).
function deriveAgreedCash(canonicalRow, agreedBankReal) {
  if (!canonicalRow) return 0
  var pkgFromTotal = Number(canonicalRow.total_amount_paise || 0) > 0
  var packageReal = (pkgFromTotal ? Number(canonicalRow.total_amount_paise || 0) : Number(canonicalRow.net_amount_paise || 0)) * (canonicalRow.lms_full_value ? 1 : 2)
  if (packageReal <= 0) return Number(canonicalRow.agreed_cash_paise || 0)
  return Math.round((packageReal - agreedBankReal) / 10)
}

// agreed_bank_paise/tax_amount_paise are LMS's own contract-level fields,
// restated identically on every function-detail row of the same contract --
// taken from exactly ONE row for the whole contract (see pickOneCanonical),
// never summed across its functions, which would multiply that contract-level
// figure by its function count. Collected/spent are safe to sum across every
// id in the pool: each id's own ledger rows are disjoint, so the total is
// just whatever money actually exists, regardless of which row it's attached
// to. Pending is then recomputed from those corrected totals. (Mirrors
// EventLedger.jsx's loadContractBalance.)
export async function computeContractBalance(pool, lmsRows) {
  var allIds = pool.map(function (e) { return e.id })
  if (allIds.length === 0) return { balance: null, balancesByEventId: {} }
  var { data, error } = await supabase.rpc('fn_event_group_balance', { p_event_ids: allIds.map(Number) })
  if (error || !data) return { balance: null, balancesByEventId: {} }
  var byId = {}
  data.forEach(function (row) { byId[row.event_id] = row })

  var canonical = pickOneCanonical(pool)
  var canonicalRow = canonical ? byId[canonical.id] : null
  var agreedBank = canonicalRow ? Number(canonicalRow.agreed_bank_paise || 0) : 0
  var tax = canonicalRow ? Number(canonicalRow.tax_amount_paise || 0) : 0
  var agreedCash = deriveAgreedCash(canonical, agreedBank)
  var collCash = 0, collBank = 0, spent = 0
  data.forEach(function (row) {
    collCash += Number(row.collected_cash_paise || 0)
    collBank += Number(row.collected_bank_paise || 0)
    spent += Number(row.spent_paise || 0)
  })
  // LMS-only collections (never touched Ambria Ops' own wallet) count toward
  // the real total too — otherwise "Collected" understates what the
  // contract has actually taken in, and "Pending" overstates what's owed.
  //
  // lmsRows here is the RAW lms-payment-collections response (pay_mode/
  // net_amount_paise), not the payment_mode/amount_paise shape EventLedger.jsx's
  // own fetchLmsPayments remaps to for its Transactions tab — this previously
  // read those wrong field names, so every row fell through to the `else`
  // (collBank) with amount_paise always undefined → 0: LMS collections were
  // silently never actually counted here at all, cancelled or not.
  ;(lmsRows || []).forEach(function (r) {
    if (isLmsRowCancelled(r)) return
    var isCash = String(r.pay_mode || '').toLowerCase().indexOf('cash') !== -1
    if (isCash) collCash += Number(r.net_amount_paise || 0)
    else collBank += Number(r.net_amount_paise || 0)
  })
  var pending = settleAcrossChannels(agreedCash, collCash, agreedBank, collBank, tax)
  return {
    balance: {
      agreed_cash_paise: agreedCash, agreed_bank_paise: agreedBank, tax_amount_paise: tax,
      collected_cash_paise: collCash, collected_bank_paise: collBank,
      pending_cash_paise: pending.pending_cash_paise,
      pending_bank_paise: pending.pending_bank_paise,
      pending_tax_paise: pending.pending_tax_paise,
      spent_paise: spent,
    },
    balancesByEventId: byId,
  }
}

// Loads every function booked on dateStr, plus every sibling function on
// OTHER dates that shares a contract with one of them — so picking either
// the 19th or the 20th of a two-day contract surfaces the same, whole
// contract, not just whichever date happened to be clicked.
export async function loadFunctionPickerPool(dateStr) {
  if (!dateStr) return { dateRows: [], allRows: [] }
  // department IS NULL normally means a stale orphan row (no contract_no, no
  // lms_event_id — never went through sync-events' normalizeVenue): blank
  // "VENUE"/"VENU" tiles with no real contract to post a cost/collection
  // against. The one legitimate department-null case is a genuine tentative
  // event (fn_create_tentative_event, 00040) — it has no department either
  // since there's no LMS contract yet — so those are let through via
  // is_tentative instead of lumped in with the junk. A tentative event that's
  // since been merged into a real one (merged_into_id set) is excluded too,
  // same as every other pick-list in the app already does for it.
  var { data } = await supabase.from('events')
    .select(FUNC_PICKER_COLS + ', is_tentative, merged_into_id')
    .eq('function_date', dateStr)
    .is('lms_cancelled_at', null)
    .is('merged_into_id', null)
    .or('department.not.is.null,is_tentative.eq.true')
    .order('event_name')
  var dateRows = data || []

  var pairs = {}
  dateRows.forEach(function (r) {
    if (r.contract_no) pairs[r.contract_no + '|' + r.department] = { contract_no: r.contract_no, department: r.department }
  })
  var pairList = Object.keys(pairs).map(function (k) { return pairs[k] })

  var siblingRows = []
  for (var i = 0; i < pairList.length; i++) {
    var p = pairList[i]
    var res = await supabase.from('events')
      .select(FUNC_PICKER_COLS)
      .eq('contract_no', p.contract_no)
      .eq('department', p.department)
      .is('merged_into_id', null)
      .is('lms_cancelled_at', null)
    siblingRows = siblingRows.concat(res.data || [])
  }

  var byId = {}
  dateRows.concat(siblingRows).forEach(function (r) { byId[r.id] = r })
  var allRows = Object.keys(byId).map(function (k) { return byId[k] })

  return { dateRows: dateRows, allRows: allRows }
}

// Same as loadFunctionPickerPool above, but for a whole date range instead of
// one day -- the Expense form's "Period" mode, where a single bill (e.g. a
// Dihari labour sheet) covers several days and needs every function booked
// across all of them, so each split-allocation row can pick which one it
// hits. Same sibling-expansion rule applies: a multi-day contract that only
// partially overlaps the picked range still resolves to its one whole
// contract, not a truncated slice of it.
export async function loadFunctionPickerPoolRange(fromStr, toStr) {
  if (!fromStr || !toStr) return { rangeRows: [], allRows: [] }
  var { data } = await supabase.from('events')
    .select(FUNC_PICKER_COLS + ', is_tentative, merged_into_id')
    .gte('function_date', fromStr)
    .lte('function_date', toStr)
    .is('lms_cancelled_at', null)
    .is('merged_into_id', null)
    .or('department.not.is.null,is_tentative.eq.true')
    .order('function_date').order('event_name')
  var rangeRows = data || []

  var pairs = {}
  rangeRows.forEach(function (r) {
    if (r.contract_no) pairs[r.contract_no + '|' + r.department] = { contract_no: r.contract_no, department: r.department }
  })
  var pairList = Object.keys(pairs).map(function (k) { return pairs[k] })

  var siblingRows = []
  for (var i = 0; i < pairList.length; i++) {
    var p = pairList[i]
    var res = await supabase.from('events')
      .select(FUNC_PICKER_COLS)
      .eq('contract_no', p.contract_no)
      .eq('department', p.department)
      .is('merged_into_id', null)
      .is('lms_cancelled_at', null)
    siblingRows = siblingRows.concat(res.data || [])
  }

  var byId = {}
  rangeRows.concat(siblingRows).forEach(function (r) { byId[r.id] = r })
  var allRows = Object.keys(byId).map(function (k) { return byId[k] })

  return { rangeRows: rangeRows, allRows: allRows }
}

// Every event row for a (contract_no, department) pair, for balance/history
// purposes — deliberately NOT filtering lms_cancelled_at, unlike the picker
// pool above. A resync mints a new event row for the same function and marks
// the old one cancelled, rather than updating it in place, but never
// re-points collections already logged against the old id, so a "cancelled"
// duplicate can still be the one real money is sitting on (mirrors
// EventLedger.jsx's own contract pool, which hit this exact gotcha first).
// Only ever call this for balance/history math once a function is already
// selected — the live-only picker pool above is still correct for what a
// user may pick as "the" function to log a new entry against.
export async function loadFullContractPool(contractNo, department) {
  if (!contractNo) return []
  var res = await supabase.from('events')
    .select(FUNC_PICKER_COLS)
    .eq('contract_no', contractNo)
    .eq('department', department)
    .is('merged_into_id', null)
  return res.data || []
}

var POOL_LINK_COLS = FUNC_PICKER_COLS + ', manual_addon_contract_no, manual_addon_department, manual_venue_link_contract_no, merged_into_id'

// A Decor/Entertainment contract's own anchor contract -- a manual link
// (fn_link_addon_contract) always wins when present; otherwise the same
// guest+venue auto-match ContractList.jsx's own consolidation pass applies,
// confirmed by sharing at least one function date (or either side having
// none). Mirrors ContractList.jsx's venueGroupsByKey/manualTarget logic
// exactly, just resolved by direct query instead of off whatever page of
// contracts that screen's own filters happened to have already loaded.
//
// The anchor no longer has to be a Venue contract -- outdoor work routinely
// has only Decor/Entertainment contracts and no Venue contract at all, and
// ContractList's merge UI lets one of those stand in as the anchor instead
// (manual_addon_department then holds 'Decor' or 'Entertainment', not
// 'Venue'). The automatic guest+venue+date match below stays Venue-only --
// it has no "venue" to match a Decor/Entertainment pair against otherwise.
async function findVenueAnchorForAddon(addon) {
  if (!addon.contract_no) return null
  if (addon.manual_addon_contract_no) {
    var anchorDept = addon.manual_addon_department || 'Venue'
    var linkedRes = await supabase.from('events').select(POOL_LINK_COLS)
      .eq('contract_no', addon.manual_addon_contract_no).eq('department', anchorDept).is('merged_into_id', null)
    var linked = (linkedRes.data || [])[0] || null
    // Same fallthrough ContractList.jsx's own consolidation allows: a manual
    // link pointing at a contract with no live rows left (e.g. the add-on
    // was unlinked on the anchor side, or that contract itself was
    // cancelled) shouldn't dead-end this lookup when a guest+venue auto-match
    // can still find the real one.
    if (linked) return linked
  }
  if (!addon.client_name || !addon.venue_name) return null
  // Checked against every function date across the ADD-ON'S OWN pool (a
  // multi-function Decor/Entertainment contract), not just the single row
  // passed in -- a sibling function's date can be the one that actually
  // overlaps the Venue contract's own dates even when this particular row's
  // doesn't.
  var addonPool = await loadFullContractPool(addon.contract_no, addon.department)
  if (addonPool.length === 0) addonPool = [addon]
  var addonDates = {}
  var addonHasDate = false
  addonPool.forEach(function (r) { if (r.function_date) { addonDates[r.function_date] = true; addonHasDate = true } })
  var candRes = await supabase.from('events').select(POOL_LINK_COLS)
    .eq('department', 'Venue').ilike('client_name', addon.client_name).ilike('venue_name', addon.venue_name)
    .is('merged_into_id', null)
  var byContract = {}
  ;(candRes.data || []).forEach(function (r) { (byContract[r.contract_no] = byContract[r.contract_no] || []).push(r) })
  var matchNo = Object.keys(byContract).find(function (cno) {
    var grp = byContract[cno]
    return !addonHasDate || grp.some(function (r) { return addonDates[r.function_date] })
  })
  return matchNo ? byContract[matchNo][0] : null
}

// Every Decor/Entertainment contract linked to this anchor contract —
// either explicitly (manual_addon_contract_no) or, when the anchor is
// itself a Venue contract, by the same automatic guest+venue match, sharing
// at least one of the anchor's own function dates (venueDates, already
// pooled across every function under it). A non-Venue anchor (outdoor work
// with no Venue contract) only ever picks up explicit manual links -- there's
// no "venue" to auto-match a second Decor/Entertainment contract against. A
// contract manually linked elsewhere never also auto-matches here (explicit
// always wins, same as ContractList.jsx's "first match sticks" rule).
async function addonsForVenue(venueContractNo, venueDepartment, clientName, venueName, venueDates) {
  var manualRes = await supabase.from('events').select(POOL_LINK_COLS)
    .in('department', ['Decor', 'Entertainment'])
    .eq('manual_addon_contract_no', venueContractNo)
    .is('merged_into_id', null)
  var autoRes = (venueDepartment === 'Venue' && clientName && venueName)
    ? await supabase.from('events').select(POOL_LINK_COLS)
        .in('department', ['Decor', 'Entertainment'])
        .ilike('client_name', clientName).ilike('venue_name', venueName)
        .is('merged_into_id', null)
    : { data: [] }
  var picked = {}
  ;(manualRes.data || []).forEach(function (r) {
    // Guard a bad/hand-edited self-link (a contract pointing at its own
    // contract_no+department) from picking itself up as its own add-on.
    if (r.contract_no === venueContractNo && r.department === venueDepartment) return
    if ((r.manual_addon_department || 'Venue') === venueDepartment) picked[r.department + '|' + r.contract_no] = r
  })
  ;(autoRes.data || []).forEach(function (r) {
    var key = r.department + '|' + r.contract_no
    if (picked[key] || r.manual_addon_contract_no) return
    if (!r.function_date || venueDates[r.function_date]) picked[key] = r
  })
  return Object.keys(picked).map(function (k) { return picked[k] })
}

// Resolves every contract genuinely linked to the one function a Wallet
// Collect / balance screen is acting against -- the same consolidation
// ContractList.jsx already applies when it folds a Venue card's Decor/
// Entertainment add-ons and a manually-linked second Venue contract into one
// combined deal (see its venueGroupsByKey/addon-fold/linkedVenue-fold pass),
// but resolved directly against the DB for just this one function, not off
// whatever page of contracts ContractList.jsx's own date/search filters
// happened to have already loaded -- that pass has its own blind spot (a
// linked add-on outside the current list's date-range filter doesn't resolve
// there either, see its own "not showing here because that contract isn't in
// the current list" note). Confirmed live (contract #00295's sibling case):
// Wallet Collect's own "Contract collection history" was missing 3 of 4 real
// collections, all logged against a linked contract this screen never knew
// to look for.
//
// Returns "primaries" -- one representative row per linked contract, the
// exact shape fetchConsolidatedContractBalance (contractBalance.js) already
// expects, and loadFullContractPool/loadLmsPayments can each be called with
// (one per entry) to build the full flattened event-id / LMS-history pool.
// A non-Venue, non-linked pick (or one with no contract_no at all, e.g. a
// tentative event) just returns itself, same as every narrower caller today.
export async function resolveContractPool(primaryId) {
  if (!primaryId) return []
  var primaryRes = await supabase.from('events').select(POOL_LINK_COLS).eq('id', Number(primaryId)).maybeSingle()
  var primary = primaryRes.data
  if (!primary || !primary.contract_no) return primary ? [primary] : []

  // "venueAnchor" despite the name may be a Decor/Entertainment contract
  // standing in for a Venue contract that doesn't exist (outdoor work) --
  // see findVenueAnchorForAddon. When primary itself isn't linked to (or
  // auto-matched into) anything else, it's a real contract in its own
  // right and may itself be the anchor OTHER contracts point at -- falling
  // back to "just [primary]" here would silently drop every add-on linked
  // to it (confirmed: starting Collect Payment from the anchor side of an
  // outdoor Decor+Entertainment merge returned only the anchor's own pool).
  var venueAnchor = primary.department === 'Venue' ? primary : ((await findVenueAnchorForAddon(primary)) || primary)

  async function venueWithAddons(venueRow) {
    var pool = await loadFullContractPool(venueRow.contract_no, venueRow.department)
    if (pool.length === 0) pool = [venueRow]
    var dates = {}
    pool.forEach(function (r) { if (r.function_date) dates[r.function_date] = true })
    var addons = await addonsForVenue(venueRow.contract_no, venueRow.department, venueRow.client_name, venueRow.venue_name, dates)
    return [venueRow].concat(addons)
  }

  var primaries = await venueWithAddons(venueAnchor)

  // Every OTHER Venue contract manually linked into this same star
  // (fn_link_venue_contracts) -- a primary can now hold any number of
  // secondaries (its old one-secondary-per-primary cap was removed), so this
  // resolves the whole pool, not just a single match. Each one's own add-ons
  // fold in too, same as ContractList.jsx's linkedVenues fold. Still only
  // one level deep -- a chain (a secondary that's itself a primary of its
  // own) is refused at the RPC level and never expected here either.
  // fn_link_venue_contracts only ever links Venue contracts to each other,
  // so this lookup is skipped entirely when the anchor itself isn't a Venue
  // contract -- there's nothing for it to find, and contract_no is numbered
  // independently per department, so matching on contract_no alone without
  // this guard could coincidentally pick up an unrelated Venue contract that
  // just happens to share the same number.
  var otherLinkedVenues = []
  if (venueAnchor.department === 'Venue') {
    // Needs POOL_LINK_COLS specifically, not loadFullContractPool's plain
    // FUNC_PICKER_COLS -- fn_link_venue_contracts only ever writes
    // manual_venue_link_contract_no onto a SECONDARY contract's own rows, so
    // when venueAnchor IS a secondary, this column has to come off its own
    // pool read, not off a column list that never carried it (which always
    // left linkNo undefined, silently skipping straight to the reverse lookup
    // below -- correct only when venueAnchor is the PRIMARY side).
    var venuePoolRes = await supabase.from('events').select(POOL_LINK_COLS)
      .eq('contract_no', venueAnchor.contract_no).eq('department', 'Venue').is('merged_into_id', null)
    var venuePool = venuePoolRes.data || []
    var linkNo = venuePool.map(function (r) { return r.manual_venue_link_contract_no }).filter(Boolean)[0]
    // The primary contract_no of this whole star -- venueAnchor's own link
    // if it's a secondary, else venueAnchor is the primary itself.
    var primaryContractNo = (linkNo && linkNo !== venueAnchor.contract_no) ? linkNo : venueAnchor.contract_no
    if (primaryContractNo !== venueAnchor.contract_no) {
      var starPrimaryRes = await supabase.from('events').select(POOL_LINK_COLS)
        .eq('contract_no', primaryContractNo).eq('department', 'Venue').is('merged_into_id', null)
      otherLinkedVenues = otherLinkedVenues.concat((starPrimaryRes.data || []).slice(0, 1))
    }
    // Every secondary sharing this same primary -- including siblings of
    // venueAnchor when venueAnchor is itself a secondary, not just the case
    // where venueAnchor is the primary looking for its one old single match.
    // A multi-function secondary has one row per function here -- only its
    // first is kept, same "one representative row per linked contract" shape
    // venueWithAddons/loadFullContractPool already resolve the rest from.
    var secondariesRes = await supabase.from('events').select(POOL_LINK_COLS)
      .eq('department', 'Venue').eq('manual_venue_link_contract_no', primaryContractNo).is('merged_into_id', null)
    var seenSecondaryContractNos = {}
    ;(secondariesRes.data || []).forEach(function (r) {
      if (r.contract_no === venueAnchor.contract_no || seenSecondaryContractNos[r.contract_no]) return
      seenSecondaryContractNos[r.contract_no] = true
      otherLinkedVenues.push(r)
    })
  }
  for (var oli = 0; oli < otherLinkedVenues.length; oli++) {
    primaries = primaries.concat(await venueWithAddons(otherLinkedVenues[oli]))
  }

  // The original pick is always included, even if it somehow fell outside
  // every match above (should never happen once a venueAnchor was found,
  // but a missing primary here would silently drop real money from the
  // screen that started this whole lookup).
  var byKey = {}
  primaries.forEach(function (r) { byKey[r.department + '|' + r.contract_no] = r })
  byKey[primary.department + '|' + primary.contract_no] = primary
  return Object.keys(byKey).map(function (k) { return byKey[k] })
}
