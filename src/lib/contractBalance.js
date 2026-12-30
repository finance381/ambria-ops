import { supabase } from './supabase'

// LMS marks a mis-entered collection cancelled by flipping pr_status to "C"
// on the same row (pr_cancel_remarks carries the reason) rather than deleting
// it or posting a paired reversal entry the way Ambria Ops' own wallet
// cancellations do. Confirmed live against get_all_payment_collection: a
// ₹19,90,000 fat-finger entry (meant to be ₹1,99,000) sat with status "C" and
// a remark saying so, while every genuine row around it was "N". Every
// consumer of lms-payment-collections' output must exclude a row this flags
// from any money total — there's nothing that nets it back out the way an
// Ambria Ops reversal does.
export function isLmsRowCancelled(r) {
  return String((r && r.status) || '').trim().toUpperCase() === 'C'
}

// An LMS resync mints a new event row for the same function rather than
// updating the old one, marking the old one lms_cancelled_at, so one real
// function can appear as several rows sharing a contract_no. Every pool this
// is called on (loadContractPool / fetchContractBalancesBatch) is already
// scoped to one contract_no + department, so no grouping key is needed here
// -- just the live-over-cancelled, highest-id-among-equals tie-break.
//
// agreed_cash_paise/agreed_bank_paise/tax_amount_paise (LMS's own header-
// level fields -- h + "cash_part"/"cheque"/"tax_amt" in sync-events) are
// restated IDENTICALLY on every function-detail row of the same contract,
// not split per function -- confirmed live: a 3-function Decor contract
// (#00144) carried the same 30,000/2,00,000 on all 3 of its rows. An earlier
// version of this picked one row per distinct FUNCTION and summed those,
// which multiplied that contract-level figure by its function count. This
// picks exactly ONE row for the whole pool instead.
function pickOneCanonical(rows) {
  var best = null
  rows.forEach(function (e) {
    var eLive = !e.lms_cancelled_at
    var bestLive = best && !best.lms_cancelled_at
    if (!best || (eLive && !bestLive) || (eLive === bestLive && Number(e.id) > Number(best.id))) best = e
  })
  return best
}

var EVT_COLS = 'id, event_name, function_date, venue_name, location, client_name, session, department, contract_no, lms_cancelled_at, total_amount_paise, net_amount_paise, agreed_cash_paise, lms_full_value'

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
// total_amount_paise carries LMS's own half-value package habit (needs *2,
// same as every other package figure this app shows) UNLESS LMS itself
// flags this specific contract as already entered at full value
// (lms_full_value, synced from LMS's own per-department "factor_0"
// indicator -- see sync-events' mapRow) -- that contract's total_amount_paise
// is already the real figure and doubling it would overstate the deal by 2x.
// net_amount_paise is the fallback when a contract has no total_amount_paise
// entered at all.
function deriveAgreedCash(canonicalRow, agreedBankReal) {
  if (!canonicalRow) return 0
  var pkgFromTotal = Number(canonicalRow.total_amount_paise || 0) > 0
  var packageReal = (pkgFromTotal ? Number(canonicalRow.total_amount_paise || 0) : Number(canonicalRow.net_amount_paise || 0)) * (canonicalRow.lms_full_value ? 1 : 2)
  if (packageReal <= 0) return Number(canonicalRow.agreed_cash_paise || 0)
  return Math.round((packageReal - agreedBankReal) / 10)
}

// Each channel settles its OWN target first -- cash collected against agreed
// cash, bank collected against agreed bank -- and only genuine surplus (money
// collected on a channel beyond what that channel's own target needed) spills
// over to help a shortfall elsewhere, cash-surplus/bank-surplus pooled and
// applied bank-then-tax, same priority order as before.
//
// This replaces an earlier version that pooled EVERYTHING collected (cash +
// bank) into one total and always drained it into the cash target first,
// regardless of which channel the money actually came in on. That was built
// for one real case -- a guest agreed to pay bank + tax but paid the whole
// thing in cash, which should still settle the deal instead of showing cash
// hugely over-collected while bank/tax sat fully pending -- but it broke the
// mirror case just as badly: confirmed live on Decor contract #00313 (agreed
// cash ₹4,25,000 / bank ₹1,50,000 / tax ₹27,000), where ₹2,00,000 cash +
// ₹1,77,000 genuinely bank-tagged collections (sitting right there in the
// Collections tab) left Bank+Tax showing as 100% pending -- the cash-first
// drain silently swallowed the real bank money into covering the cash
// shortfall before bank ever got a look at its own target, even though bank
// had actually been paid in full (₹1,77,000 against a ₹1,77,000 bank+tax
// target) and only cash was genuinely short.
//
// Own-channel-first fixes that: bank's own ₹1,77,000 clears bank (₹1,50,000)
// then tax (₹27,000) with ₹0 surplus left, cash's own ₹2,00,000 against
// ₹4,25,000 leaves a real ₹2,25,000 cash shortfall with no surplus anywhere
// to cross-subsidize it -- Pending now correctly reads Bank ₹0 / Cash
// ₹2,25,000, same ₹2,25,000 total still owed either way.
//
// Whatever surplus remains after bank and tax are both fully covered is real
// over-collection beyond the whole deal, folded back into cash (negative =
// over-collected), same convention as before.
export function settleAcrossChannels(agreedCash, collCash, agreedBank, collBank, tax) {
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

// A net-negative Function Add-on total is a discount/credit against the
// real amount owed, not a separate due with its own collection flow (a
// net-positive total stays that way -- see reconcileFunctionAddons below,
// only a genuine cash surplus pays that down). The credit is applied cash
// first, then bank, same channel-priority settleAcrossChannels itself
// uses -- confirmed live, contract #00595: a -Rs.58,800 net Function
// Add-on total left Pending -- cash still showing the full Rs.58,800 LMS-
// package shortfall forever, even though the collected total already
// matched the discounted Total Deal exactly, because pendingCashPaise/
// pendingBankPaise only ever settle against LMS's own agreed_cash/
// agreed_bank and never knew the discount existed. All paise here must
// already be true scale (functionAddonsTotalPaise always is; pass
// pending_cash_paise *10 in, same as every other true-scale use of it).
export function netFunctionAddonCredit(pendingCashPaise, pendingBankPaise, functionAddonsTotalPaise) {
  if (functionAddonsTotalPaise >= 0) return { cash: pendingCashPaise, bank: pendingBankPaise }
  var credit = -functionAddonsTotalPaise
  var creditToCash = Math.min(credit, Math.max(0, pendingCashPaise))
  var cash = pendingCashPaise - creditToCash
  var remaining = credit - creditToCash
  var creditToBank = Math.min(remaining, Math.max(0, pendingBankPaise))
  var bank = pendingBankPaise - creditToBank
  var leftover = remaining - creditToBank
  if (leftover > 0) cash -= leftover
  return { cash: cash, bank: bank }
}

// One place this app decides what a contract still owes once a Function
// Add-on's own net (a surcharge with no collection channel of its own, or a
// discount against the real amount owed) is folded in. Used to be three
// near-duplicate copies of this same math -- the list's own Balance column,
// the detail view's Settled badge, the detail view's own Balance box
// breakdown, and the print statement's isSettled each grew their own
// slightly-diverging version, and they could genuinely disagree (confirmed
// live more than once: contract #00713 and contract #00540 each showed the
// list and the detail view reading different Settled/Due states for the
// same contract, for two different reasons -- a Function Add-on the list
// didn't know about, and a linked contract's own money the list didn't pool
// in). All four now call this instead.
//
// lb: a reconciled balance (pending_cash_paise/pending_bank_paise/
// pending_tax_paise -- the shape every balance function in this file
// returns). functionAddonsTotalPaise: true-scale, optional, default 0 -- a
// surcharge (positive) has no collection channel of its own and only a
// genuine CASH surplus can pay it down (never a bank surplus, same
// restriction this app has always applied); a discount (negative) is
// netted as a credit against pendingCash then pendingBank instead (see
// netFunctionAddonCredit above).
//
// Returns:
//   pendingCashPaise / pendingBankPaise: true scale, NOT clamped at 0 (a
//     real surplus is a genuine negative number here, same convention
//     settleAcrossChannels/sumBalances already use)
//   addonDuePaise: what's left of a surcharge after any cash surplus paid
//     it down (always 0 for a discount, or when there's no Function
//     Add-on at all)
//   totalPendingPaise: the three figures above, EACH clamped to 0 first,
//     then summed -- a surplus on one channel never cancels a real due on
//     another here, same rule every caller's own on-screen lines already
//     follow
//   settled: true only when nothing is left owing anywhere
//   surplusPaise: whatever cash surplus remains once the add-on (if any)
//     has had first claim on it -- only meaningful once bank itself is
//     also not due (see the list's own "surplus" label for how this is
//     used)
export function reconcileFunctionAddons(lb, functionAddonsTotalPaise) {
  if (!lb) return null
  var addonNet = Number(functionAddonsTotalPaise || 0)
  var net = netFunctionAddonCredit(Number(lb.pending_cash_paise || 0) * 10,
    Number(lb.pending_bank_paise || 0) + Number(lb.pending_tax_paise || 0), addonNet)
  var surplusAvailable = Math.max(0, -net.cash)
  var addonOffset = addonNet > 0 ? Math.min(addonNet, surplusAvailable) : 0
  var addonDue = addonNet > 0 ? addonNet - addonOffset : 0
  var totalPending = Math.max(0, net.cash) + Math.max(0, net.bank) + addonDue
  return {
    pendingCashPaise: net.cash, pendingBankPaise: net.bank,
    addonDuePaise: addonDue, totalPendingPaise: totalPending,
    settled: totalPending <= 0,
    surplusPaise: surplusAvailable - addonOffset,
  }
}

// A live, reconciled balance (fetchContractBalanceSummary/
// fetchContractBalancesBatch/fetchConsolidatedContractBalance's own `total`
// all share this shape) turned into one true-scale settled/due/surplus
// figure -- one place every screen that shows a quick settled/due/surplus
// read calls, instead of each growing its own near-duplicate copy of this
// same three-way split (see reconcileFunctionAddons' own comment for the
// live mismatches that caused, the first time around).
export function reconciledDueDisplay(lb, functionAddonsTotalPaise) {
  var r = reconcileFunctionAddons(lb, functionAddonsTotalPaise)
  if (!r) return null
  if (r.totalPendingPaise > 0) return { settled: false, amountPaise: r.totalPendingPaise, label: 'due' }
  if (r.pendingBankPaise <= 0 && r.surplusPaise > 0) return { settled: false, amountPaise: r.surplusPaise, label: 'surplus' }
  return { settled: true }
}

// What LMS itself has collected on one contract (payments made outside
// Ambria Ops' wallet). Cash comes back on the hidden ÷10 scale already (the
// edge function converts it), bank in full. null when LMS can't be reached.
export async function fetchLmsCollected(contractNo, department) {
  if (!contractNo) return null
  try {
    var sessionRes = await supabase.auth.getSession()
    var token = sessionRes.data && sessionRes.data.session ? sessionRes.data.session.access_token : null
    var lmsRes = await supabase.functions.invoke('lms-payment-collections', {
      body: { contract_no: contractNo, department: department || '' },
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    })
    if (lmsRes.error) return null
    var cash = 0, bank = 0
    ;((lmsRes.data && lmsRes.data.data) || []).forEach(function (r) {
      if (isLmsRowCancelled(r)) return
      var isCash = String(r.pay_mode || '').toLowerCase().indexOf('cash') !== -1
      if (isCash) cash += Number(r.net_amount_paise || 0)
      else bank += Number(r.net_amount_paise || 0)
    })
    return { cash: cash, bank: bank }
  } catch { return null /* LMS unreachable — still show what Ambria Ops itself knows */ }
}

// LMS payment totals per contract, remembered in this browser for 30 min
// (survives a reload) and shared by the contract list and the detail view.
// A remembered answer is returned at once while a fresh one is fetched
// quietly once it is over 3 min old; LMS (a slow live call) is only waited
// on for a contract not seen in the last 30 min.
var LMS_CACHE_KEY = 'contracts.lmsCollected.v1'
var LMS_CACHE_TTL = 30 * 60 * 1000
var LMS_COLLECTED_CACHE = (function () {
  try { return JSON.parse(localStorage.getItem(LMS_CACHE_KEY) || '{}') || {} } catch (e) { return {} }
})()
function saveLmsCache() {
  try {
    var now = Date.now()
    Object.keys(LMS_COLLECTED_CACHE).forEach(function (k) { if (now - LMS_COLLECTED_CACHE[k].at > LMS_CACHE_TTL) delete LMS_COLLECTED_CACHE[k] })
    localStorage.setItem(LMS_CACHE_KEY, JSON.stringify(LMS_COLLECTED_CACHE))
  } catch (e) {}
}
function freshLmsCollected(contractNo, department) {
  var key = (contractNo || '') + '|' + (department || '')
  return fetchLmsCollected(contractNo, department).then(function (val) {
    if (val) { LMS_COLLECTED_CACHE[key] = { at: Date.now(), val: val }; saveLmsCache() }
    return val
  })
}
// The remembered totals right now, without asking LMS -- null if none.
export function peekLmsCollected(contractNo, department) {
  var hit = LMS_COLLECTED_CACHE[(contractNo || '') + '|' + (department || '')]
  return hit && Date.now() - hit.at < LMS_CACHE_TTL ? hit.val : null
}
// A screen that fetched LMS itself hands the totals back here, so the
// contract list and the detail view stay in step.
export function rememberLmsCollected(contractNo, department, val) {
  if (!contractNo || !val) return
  LMS_COLLECTED_CACHE[contractNo + '|' + (department || '')] = { at: Date.now(), val: val }
  saveLmsCache()
}
export function fetchLmsCollectedCached(contractNo, department) {
  if (!contractNo) return Promise.resolve(null)
  var key = (contractNo || '') + '|' + (department || '')
  var hit = LMS_COLLECTED_CACHE[key]
  if (hit && Date.now() - hit.at < LMS_CACHE_TTL) {
    if (Date.now() - hit.at > 3 * 60 * 1000) freshLmsCollected(contractNo, department)
    return Promise.resolve(hit.val)
  }
  return freshLmsCollected(contractNo, department)
}

// One LMS call covering every contract/department at once, grouped
// server-side into a lookup map (see the edge function's own `bulk` branch)
// -- for a caller that needs LMS-reconciled money for hundreds of contracts
// (the Contracts tab's bulk export) without one live call per contract.
// Returns { map, raw_count } -- raw_count lets a caller tell "LMS answered,
// genuinely nothing in this window" apart from "LMS never answered" even
// though both leave every lookup empty; null if LMS couldn't be reached at
// all, in which case the caller should fall back to Ops-only money AND say so
// (don't let a silently-empty map pass as a real reconciliation).
export async function fetchLmsCollectedBulkMap() {
  try {
    var sessionRes = await supabase.auth.getSession()
    var token = sessionRes.data && sessionRes.data.session ? sessionRes.data.session.access_token : null
    var res = await supabase.functions.invoke('lms-payment-collections', {
      body: { bulk: true },
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    })
    if (res.error || !res.data || !res.data.map) return null
    return { map: res.data.map, raw_count: Number(res.data.raw_count || 0) }
  } catch { return null }
}
// contractNo/department -> { cash_paise, bank_paise } from the bulk map
// above, same key convention the edge function builds it with (department
// lowercased). null if the map itself is null or has nothing for this pair.
export function lmsBulkLookup(map, contractNo, department) {
  if (!map || !contractNo) return null
  return map[String(contractNo).trim() + '|' + String(department || '').trim().toLowerCase()] || null
}

// Many contracts at once, Ambria Ops' own money only (no LMS -- add that
// with fetchLmsCollected, so a screen can show these figures first instead
// of waiting on LMS). Same pooling and canonical-row rules as
// fetchContractBalanceSummary below, but two round trips for the whole list
// instead of three per contract. contracts: [{ id, contract_no, department }].
// Returns one entry per contract, in order (null if it couldn't be read).
export async function fetchContractBalancesBatch(contracts) {
  var nos = []
  contracts.forEach(function (c) { if (c.contract_no && nos.indexOf(c.contract_no) === -1) nos.push(c.contract_no) })
  var res = await Promise.all([
    supabase.from('events').select(EVT_COLS).in('id', contracts.map(function (c) { return Number(c.id) })),
    nos.length ? supabase.from('events').select(EVT_COLS).in('contract_no', nos).is('merged_into_id', null) : Promise.resolve({ data: [] }),
  ])
  if (res[0].error || res[1].error) return contracts.map(function () { return null })
  var primaryById = {}
  ;(res[0].data || []).forEach(function (e) { primaryById[e.id] = e })

  var pools = contracts.map(function (c) {
    var primary = primaryById[c.id]
    if (!primary) return null
    var pool = [primary]
    if (primary.contract_no && primary.department) {
      var same = (res[1].data || []).filter(function (e) { return e.contract_no === primary.contract_no && e.department === primary.department })
      if (same.length > 0) pool = same
    }
    return pool
  })

  var allIds = []
  pools.forEach(function (p) { (p || []).forEach(function (e) { if (allIds.indexOf(Number(e.id)) === -1) allIds.push(Number(e.id)) }) })
  if (allIds.length === 0) return contracts.map(function () { return null })
  var rpc = await supabase.rpc('fn_event_group_balance', { p_event_ids: allIds })
  if (rpc.error || !rpc.data) return contracts.map(function () { return null })
  var byId = {}
  rpc.data.forEach(function (row) { byId[row.event_id] = row })

  return pools.map(function (pool) {
    if (!pool) return null
    var canonical = pickOneCanonical(pool)
    var canonicalRow = canonical ? byId[canonical.id] : null
    var agreedBank = canonicalRow ? Number(canonicalRow.agreed_bank_paise || 0) : 0
    var tax = canonicalRow ? Number(canonicalRow.tax_amount_paise || 0) : 0
    var agreedCash = deriveAgreedCash(canonical, agreedBank)
    var collCash = 0, collBank = 0, spent = 0
    pool.forEach(function (e) {
      var row = byId[e.id]
      if (!row) return
      collCash += Number(row.collected_cash_paise || 0)
      collBank += Number(row.collected_bank_paise || 0)
      spent += Number(row.spent_paise || 0)
    })
    // Same settlement as reconcileOneContract above (no LMS-only payments
    // here though -- this batch path is Ambria Ops' own money only, see this
    // function's own opening comment).
    var pending = settleAcrossChannels(agreedCash, collCash, agreedBank, collBank, tax)
    return {
      agreed_cash_paise: agreedCash, agreed_bank_paise: agreedBank, tax_amount_paise: tax,
      collected_cash_paise: collCash, collected_bank_paise: collBank,
      pending_cash_paise: pending.pending_cash_paise,
      pending_bank_paise: pending.pending_bank_paise,
      pending_tax_paise: pending.pending_tax_paise,
      spent_paise: spent,
    }
  })
}

// The pool for one contract (every event row sharing its contract_no +
// department, resync duplicates included) plus the raw per-id balance rows
// and LMS's own payment history for it -- everything fetchOneContractBalance
// needs, split out so fetchConsolidatedContractBalance can fetch several of
// these in parallel instead of one at a time.
async function loadContractPool(primary) {
  // LMS (slow) is asked right away, beside the pool + balance reads below,
  // not after them -- and answered from the shared cache when it can be
  var lmsP = primary.contract_no ? fetchLmsCollectedCached(primary.contract_no, primary.department) : Promise.resolve(null)
  var pool = [primary]
  if (primary.contract_no) {
    // department IS part of the key: LMS numbers each department's contracts
    // in its own independent sequence, so contract_no alone can collide
    // across two unrelated real contracts in different departments.
    var sameContract = await supabase.from('events').select(EVT_COLS)
      .eq('contract_no', primary.contract_no)
      .eq('department', primary.department)
      .is('merged_into_id', null)
    if (sameContract.data && sameContract.data.length > 0) pool = sameContract.data
  }
  var allIds = pool.map(function (e) { return e.id })
  var balRes = await supabase.rpc('fn_event_group_balance', { p_event_ids: allIds.map(Number) })
  var lms = await lmsP
  return { pool: pool, balanceRows: (balRes.data || []), balanceError: balRes.error, lms: lms }
}

// One contract's reconciled balance, given its already-loaded pool + balance
// rows + LMS payments (see loadContractPool). Agreed targets come from
// exactly ONE row for the whole contract (see pickOneCanonical -- LMS
// restates the same contract-level figure on every function row, so summing
// one per function would multiply it); Collected/Spent sum across every row
// in the pool, since each one's event_ledger rows are real, disjoint money.
function reconcileOneContract(loaded) {
  if (loaded.balanceError || loaded.balanceRows.length === 0) return null
  var byId = {}
  loaded.balanceRows.forEach(function (row) { byId[row.event_id] = row })

  var canonical = pickOneCanonical(loaded.pool)
  var canonicalRow = canonical ? byId[canonical.id] : null
  var agreedBank = canonicalRow ? Number(canonicalRow.agreed_bank_paise || 0) : 0
  var tax = canonicalRow ? Number(canonicalRow.tax_amount_paise || 0) : 0
  var agreedCash = deriveAgreedCash(canonical, agreedBank)
  var collCash = 0, collBank = 0, spent = 0
  loaded.balanceRows.forEach(function (row) {
    collCash += Number(row.collected_cash_paise || 0)
    collBank += Number(row.collected_bank_paise || 0)
    spent += Number(row.spent_paise || 0)
  })
  if (loaded.lms) { collCash += loaded.lms.cash; collBank += loaded.lms.bank }

  var pending = settleAcrossChannels(agreedCash, collCash, agreedBank, collBank, tax)
  return {
    agreed_cash_paise: agreedCash, agreed_bank_paise: agreedBank, tax_amount_paise: tax,
    collected_cash_paise: collCash, collected_bank_paise: collBank,
    pending_cash_paise: pending.pending_cash_paise,
    pending_bank_paise: pending.pending_bank_paise,
    pending_tax_paise: pending.pending_tax_paise,
    spent_paise: spent,
  }
}

export function sumBalances(list) {
  var keys = ['agreed_cash_paise', 'agreed_bank_paise', 'tax_amount_paise', 'collected_cash_paise',
    'collected_bank_paise', 'pending_cash_paise', 'pending_bank_paise', 'pending_tax_paise', 'spent_paise']
  var out = {}
  keys.forEach(function (k) { out[k] = 0 })
  list.forEach(function (b) {
    if (!b) return
    keys.forEach(function (k) { out[k] += Number(b[k] || 0) })
  })
  // Deliberately NOT clamped at zero, in or out of this loop: each contract's
  // own pending figure can go negative (over-collected, see
  // reconcileOneContract, which already returns it unclamped for exactly this
  // reason), and real money collected on one linked contract that genuinely
  // exceeds its own target should be able to offset a shortfall on another
  // contract in the SAME consolidated deal (Venue + its linked Decor/
  // Entertainment add-ons are one guest's one package, not unrelated
  // bookings) -- or offset a Function Add-on's own pending, which every
  // caller of this nets separately (see ContractList.jsx's isSettled/Pending
  // — Function Add-ons). An earlier version clamped each contract's pending
  // at zero before summing: confirmed live it overstated the combined
  // Pending by exactly the over-collected amount on contract #00500 (Venue
  // over-collected by Rs.52,000, its linked Decor add-on Rs.5,50,000 still
  // fully due -- true combined Pending Rs.4,98,000, showed Rs.5,50,000
  // instead). A later version clamped only the final combined total here
  // instead, which still broke the Function Add-on netting one level up
  // (confirmed live on contract #00848): that netting needs to see this
  // value negative when there IS a real surplus, and clamping it to 0 here,
  // before it ever reaches that caller, destroys the one signal it needs.
  // Every caller already clamps at zero for its own DISPLAY (print's
  // `Math.max(d.pendingCashPaise, 0)`, the on-screen `pendingCash > 0 ...`)
  // -- this function doesn't need to, and must not, do that again upstream.
  return out
}

// Pools every event sharing this contract's contract_no, sums Collected/Spent
// across all of them (each one's event_ledger rows are real, disjoint money —
// see EventLedger's loadContractBalance), takes Agreed targets from exactly
// one row for the whole contract (see pickOneCanonical), and folds in LMS's
// own payment history for collections made outside Ambria Ops' wallet
// entirely.
//
// This is a standalone copy of the same math EventLedger.jsx's
// loadContractBalance/fetchLmsPayments already do internally — kept separate
// so a caller can get just the numbers without mounting that whole component.
// Change one, check the other.
export async function fetchContractBalanceSummary(eventId) {
  var primaryRes = await supabase.from('events').select(EVT_COLS).eq('id', Number(eventId)).maybeSingle()
  if (!primaryRes.data) return null
  var loaded = await loadContractPool(primaryRes.data)
  return reconcileOneContract(loaded)
}

// The consolidated-card version: several contracts behind one guest+function
// (Venue + Decor + Entertainment, each its own contract_no/department) pooled
// into one combined balance, plus a per-contract breakdown so the combined
// figure never hides where it came from. primaries: the anchor `events` row
// for each contract (any row in that contract's own pool works — it's
// re-pooled here the same way fetchContractBalanceSummary does for one).
// Returns { total, byContract: [{ id, department, contract_no, balance }] },
// or null if none of the contracts had a readable balance. `id` is each
// primary's own `events.id` -- unlike department+contract_no (which a
// tentative/unlinked row can share as null with an unrelated one), it's
// always present and unique, so a caller can match a specific primary back
// to its own entry without relying on that pair.
export async function fetchConsolidatedContractBalance(primaries) {
  var loadedList = await Promise.all((primaries || []).filter(Boolean).map(loadContractPool))
  var reconciled = loadedList.map(reconcileOneContract)
  var byContract = primaries.map(function (p, i) {
    return { id: p.id, department: p.department, contract_no: p.contract_no, balance: reconciled[i] }
  }).filter(function (c) { return c.balance })
  if (byContract.length === 0) return null
  return { total: sumBalances(reconciled), byContract: byContract }
}
