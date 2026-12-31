// supabase/functions/ambria-ims-expenses/index.ts
// Read-only endpoint for the separate Ambria IMS app. IMS already stores the
// LMS entry number for each deal (client_ledger.lmsLeadId) and we store the
// exact same raw value, untransformed, as events.contract_no (see
// sync-events/index.ts: `const entryNo = (e[dep.entryNo] || "").trim()` ->
// `contract_no: entryNo || null` for every department). That shared value is
// the join key — no new column or form field needed on our side.
//
// contract_no is NOT globally unique: each LMS department (Venue/Catering/
// Decor/Entertainment) numbers its own contracts independently (see the same
// gotcha documented in lms-payment-collections/index.ts), so a bare
// contract_no can match more than one unrelated real-world deal. Callers
// should pass lms_department whenever they know it (IMS does, since it
// already distinguishes "venue booking" vs "decor contract" by which raw LMS
// field the number came from) to disambiguate at the events lookup.
//
// Pools every event row sharing contract_no (+lms_department if given),
// including LMS-resync-superseded duplicates -- expenses may be attached to
// an id that a later resync marked lms_cancelled_at on, same lesson as
// EventLedger.jsx's _buildContractGroup/contractBalance.js's pool.
//
// expense_allocations.department does NOT carry Ambria IMS's 7 department
// names (Furniture/Floral/Structure/Tenting/Transport/Lighting/Fabric) -- it
// only ever holds Venue/Catering/Decor/Department (the same LMS contract-type
// vocabulary as events.department). The real per-department breakdown IMS
// wants lives one level down, as a 3-letter prefix on expense_sub_types.name
// for allocations booked under department = 'Decor' (confirmed against live
// data: FRN-/FLR-/STR-/TNT-/TRN-/LGT-/FBR- prefixes cover exactly IMS's 7).
// Anything else (ADD-, TRP-, KTM-, etc.) is Decor overhead that doesn't map
// to one of the 7 and is surfaced with its raw sub-type name untouched.
//
// Response shape: one object per expense_allocations row (an expense split
// across departments produces one row per split), with every column IMS
// asked for passed through as-is -- no new columns, no new capture UI, just
// stop trimming. `department`/`amount`/`date`/`loggedBy` keep their existing
// meaning for backward compatibility. `label` is REMOVED (breaking change --
// coordinate with IMS before/at deploy): it used to silently collapse
// `category` and `remarks` into one field with fallback logic that made the
// two indistinguishable; they're now separate, un-merged fields. `remarks`
// is null when nothing was typed -- no fallback to the category name.
// receipt_path/receipt_paths are passed through as raw storage paths, and
// receiptFiles carries a signed 1h link for each of them, ready to show.
//
// A "Period" expense (ExpenseForm.jsx's Function Date -> Period toggle, a
// bill spanning several days) never sets its own event_id/extra_event_ids --
// Period mode only renders a function picker PER split-allocation row (see
// renderFunctionPicker), never the parent FunctionPickerGrid that writes the
// expense's own top-level eventId/extraEventIds state. So its event_id is
// always NULL, and the original `.in("event_id", eventIds)` query below
// (matching on the EXPENSE's own event_id) unconditionally excluded every
// Period expense, for every contract, 100% of the time -- not an occasional
// mismatch. Fixed by also matching via each expense's OWN allocations'
// event_id (which pickAllocationFunction always points at *some* function of
// the right contract already, even on its own separate "picks the wrong
// function within a multi-function contract" bug -- sufficient for the
// contract-level total IMS actually wants, no need to fix that picker here).
// The two match sets are merged through a single Set of expense ids before
// the allocations fetch below, so a Single-date expense that happens to
// match via both paths still contributes its real allocation rows exactly
// once -- nothing changes for what already worked.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
}
function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } })
}
function authOk(req: Request): boolean {
  const expected = Deno.env.get("AMBRIA_IMS_TO_OPS_SECRET") || ""
  return !!expected && (req.headers.get("Authorization") || "") === "Bearer " + expected
}

// expense_sub_types.name prefix (text before the first "-") -> Ambria IMS
// department name, for allocations booked under expense_allocations.department
// = 'Decor'. Confirmed against live data (see commit message / session notes).
const DECOR_PREFIX_TO_DEPT: Record<string, string> = {
  FRN: "Furniture",
  FLR: "Floral",
  STR: "Structure",
  TNT: "Tenting",
  TRN: "Transport",
  LGT: "Lighting",
  FBR: "Fabric",
}
// Any other 'Decor' allocation (ADD-Miscellaneous, ADD-Food, ADD-Conveyance,
// ADD-Commission, ...) goes to IMS's "Others" department instead of staying
// "Decor", a name no IMS tab ever asks for.
const DECOR_OTHERS_DEPT = "Others"

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405)
  if (!authOk(req)) return json({ error: "unauthorized" }, 401)

  const url = new URL(req.url)
  const contractNo = (url.searchParams.get("contract_no") || "").trim()
  const lmsDepartment = (url.searchParams.get("lms_department") || "").trim() // Venue|Catering|Decor|Entertainment
  const department = (url.searchParams.get("department") || "").trim() // ops dept, e.g. Furniture — filters expense_allocations only
  if (!contractNo) return json({ error: "contract_no required" }, 400)

  const supa = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  )

  const EV_COLS = "id, contract_no, department, contact_number, client_name, venue_name, function_date, event_name, session"
  let eventsQuery = supa.from("events").select(EV_COLS).eq("contract_no", contractNo).is("merged_into_id", null)
  if (lmsDepartment) eventsQuery = eventsQuery.eq("department", lmsDepartment)
  const { data: events, error: eventsErr } = await eventsQuery
  if (eventsErr) return json({ error: eventsErr.message }, 500)
  if (!events || events.length === 0) return json([], 200)
  // String-keyed for every membership check below -- events.id is bigint,
  // which PostgREST/supabase-js can hand back as either a JS number or a
  // string depending on magnitude, so a strict `.includes()`/Set lookup
  // against the raw values risks a false negative on a type mismatch.
  const ownIdStrSet = new Set(events.map((e: any) => String(e.id)))

  // Sibling contracts of the SAME function. LMS gives each department its own
  // contract, and Ops' cost-entry picker saves a cost against the first
  // contract on the function tile (Venue, Decor, Catering, Entertainment --
  // functionPicker.js / ui.js deptOrder). So an in-house Decor cost sits on
  // the VENUE contract's event, and IMS asking for the Decor contract got []
  // (live: Pankaj Mittal 12 Dec -- Decor 00509 empty, Venue 00585 has them).
  // A sibling CONTRACT is another department's contract that shares at least
  // one function with this one: same date, same client phone, same venue
  // (same client name instead, for outdoor placeholder venues -- see below).
  // Phone alone is not enough (placeholder numbers repeat across unrelated
  // clients), and the venue must match so a guest's function at a different
  // venue never mixes in. Once a sibling contract is found, ALL of its
  // functions count, not just the shared date -- one Venue contract can run
  // a function this Decor contract doesn't list (live: Vinod Mishra, Venue
  // 00485 has 10 + 11 Dec, Decor 00634 only 11 Dec; the decor spend sat on
  // the 10 Dec function). Only allocations booked under Decor (or the
  // requested department) are taken from a sibling, so the Venue/Catering
  // contract's own costs never leak in. Contracts of the same department as
  // this one are never siblings -- a guest's second Decor contract is a deal
  // of its own.
  const digits10 = (v: unknown) => {
    const d = String(v ?? "").replace(/\D/g, "")
    if (d.length === 12 && d.startsWith("91")) return d.slice(2)
    if (d.length === 11 && d.startsWith("0")) return d.slice(1)
    return d
  }
  const norm = (v: unknown) => String(v ?? "").trim().toLowerCase()
  const ownByDate: Record<string, any[]> = {}
  events.forEach((e: any) => {
    if (!e.function_date || digits10(e.contact_number).length !== 10) return
    ;(ownByDate[e.function_date] = ownByDate[e.function_date] || []).push(e)
  })
  const fnDates = Object.keys(ownByDate)
  const ownDepts = new Set(events.map((e: any) => e.department))
  let siblingIds: any[] = []
  if (fnDates.length > 0) {
    const { data: sameDay, error: sibErr } = await supa
      .from("events").select(EV_COLS)
      .in("function_date", fnDates)
      .is("merged_into_id", null)
    if (sibErr) return json({ error: sibErr.message }, 500)
    // Outdoor work with no real venue gets a per-department placeholder from
    // sync-events' normalizeVenue ("Outdoor Decor", "Outdoor Entertainment"),
    // which never equal each other. There the client name must match instead.
    // Departments type the same guest's name differently ("Manushi Rana" vs
    // "Manushi", "MR KAMAL" vs "Kamal"), so one shared word is enough.
    const isPlaceholder = (v: unknown) => /^outdoor /.test(norm(v))
    const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "sir", "ji", "shri", "smt"])
    const words = (v: unknown) => new Set(norm(v).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !TITLES.has(w)))
    const sameName = (a: unknown, b: unknown) => {
      const wb = words(b)
      for (const w of words(a)) if (wb.has(w)) return true
      return false
    }
    const samePlace = (o: any, r: any) => {
      if (isPlaceholder(o.venue_name) || isPlaceholder(r.venue_name)) return sameName(o.client_name, r.client_name)
      return !!norm(o.venue_name) && norm(o.venue_name) === norm(r.venue_name)
    }
    const sibContracts = new Map<string, { no: string, dept: string }>()
    ;(sameDay || []).forEach((r: any) => {
      if (ownIdStrSet.has(String(r.id)) || !r.contract_no || ownDepts.has(r.department)) return
      const phone = digits10(r.contact_number)
      if (phone.length !== 10) return
      const shares = (ownByDate[r.function_date] || []).some((o: any) =>
        digits10(o.contact_number) === phone && samePlace(o, r))
      if (shares) sibContracts.set(r.department + "|" + r.contract_no, { no: r.contract_no, dept: r.department })
    })
    // One sibling contract can be linked to SEVERAL of this guest's contracts
    // of our own department (e.g. Venue 00312 with Decor 00534 and 00488).
    // Each sibling function goes to exactly one of them, so the same cost
    // never shows in two IMS deals:
    //   - a peer with a function on that same date owns it (two peers on
    //     the same date: the one matching function name, then session, then
    //     lowest key -- deterministic, so both queries agree);
    //   - no peer on that date (Vinod Mishra's 10 Dec Lunch) -> the peer
    //     whose nearest function date is closest owns it (tie: lowest key).
    // Only functions owned by THIS contract are taken.
    const ownKeys = new Set(events.map((e: any) => e.department + "|" + contractNo))
    const dayMs = (d: string) => Date.parse(d + "T00:00:00Z")
    for (const c of sibContracts.values()) {
      const { data: rows, error: cErr } = await supa
        .from("events").select(EV_COLS)
        .eq("contract_no", c.no).eq("department", c.dept)
        .is("merged_into_id", null)
      if (cErr) return json({ error: cErr.message }, 500)
      const sibRows = (rows || []).filter((r: any) => !ownIdStrSet.has(String(r.id)))
      const phones = [...new Set(sibRows.map((r: any) => digits10(r.contact_number)).filter((p: string) => p.length === 10))]
      let peerRows: any[] = []
      for (const p of phones) {
        // Live rows only: a contract LMS cancelled (lms_cancelled_at) must
        // not win a function from the live one that replaced it (live:
        // Decor 00488 cancelled, 00534 live, same guest and functions).
        const { data: pr, error: pErr } = await supa
          .from("events").select(EV_COLS)
          .in("department", [...ownDepts]).ilike("contact_number", "%" + p)
          .is("merged_into_id", null).is("lms_cancelled_at", null)
        if (pErr) return json({ error: pErr.message }, 500)
        peerRows = peerRows.concat(pr || [])
      }
      // Peers = our-department contracts sharing at least one function with
      // this sibling contract (same rule that found the sibling).
      const peerDates: Record<string, Set<string>> = {}
      peerRows.forEach((pe: any) => {
        if (!pe.contract_no || !pe.function_date) return
        const k = pe.department + "|" + pe.contract_no
        ;(peerDates[k] = peerDates[k] || new Set()).add(pe.function_date)
      })
      const linked = Object.keys(peerDates).filter((k) =>
        peerRows.some((pe: any) => pe.department + "|" + pe.contract_no === k &&
          sibRows.some((r: any) => r.function_date === pe.function_date &&
            digits10(r.contact_number) === digits10(pe.contact_number) && samePlace(pe, r))))
      for (const ok of ownKeys) if (!linked.includes(ok)) linked.push(ok)
      linked.sort()
      const fnScore = (k: string, r: any) => {
        let best = 0
        peerRows.forEach((pe: any) => {
          if (pe.department + "|" + pe.contract_no !== k || pe.function_date !== r.function_date) return
          const sc = (norm(pe.event_name) && norm(pe.event_name) === norm(r.event_name) ? 2 : 0) +
            (norm(pe.session) && norm(pe.session) === norm(r.session) ? 1 : 0)
          if (sc > best) best = sc
        })
        return best
      }
      const ownerOf = (r: any) => {
        const date = r.function_date
        if (!date) return linked[0]
        const sameDate = linked.filter((k) => peerDates[k] && peerDates[k].has(date))
        if (sameDate.length) {
          // Two peers on the same day (Sangeet + Haldi): the one whose
          // function name, then session, matches this sibling function.
          return sameDate.slice().sort((a, b) => fnScore(b, r) - fnScore(a, r) || (a < b ? -1 : 1))[0]
        }
        let best = linked[0], bestGap = Infinity
        for (const k of linked) {
          for (const d of peerDates[k] || []) {
            const gap = Math.abs(dayMs(d) - dayMs(date))
            if (gap < bestGap) { bestGap = gap; best = k }
          }
        }
        return best
      }
      sibRows.forEach((r: any) => { if (ownKeys.has(ownerOf(r))) siblingIds.push(r.id) })
    }
  }
  const siblingIdStrSet = new Set(siblingIds.map((id: any) => String(id)))
  const siblingDepts = new Set(["Decor", lmsDepartment || "Decor"])
  const eventIds = events.map((e: any) => e.id).concat(siblingIds)

  const EXPENSE_COLUMNS = [
    "id", "expense_date", "user_id", "description", "vendor_name",
    "travel_from", "travel_to", "travel_mode",
    "status", "reviewed_by", "reviewed_at", "dept_approved_by", "dept_approved_at",
    "rejection_reason", "flag_reason",
    "penalty_paise", "penalized_by", "penalized_at",
    "acknowledged_by", "acknowledged_at",
    "deduction_type", "tax_paise", "batch_id", "item_receipt_status",
    "receipt_path", "receipt_paths",
    "deleted_at", "deleted_by", "delete_reason",
    "payment_cash_paise", "payment_credit_paise", "payment_credit_mode", "due_date",
    "payment_credit_cash_paise", "payment_credit_bank_paise", "cash_due_date", "bank_due_date",
    "checked_by", "checked_at", "tally_entered_by", "tally_entered_at",
    "event_id", "extra_event_ids", "metadata",
    "expense_type_id", "expense_sub_type_id",
  ].join(", ")

  const { data: ownEventExpenses, error: expErr } = await supa
    .from("expenses")
    .select(EXPENSE_COLUMNS)
    .in("event_id", eventIds)
  if (expErr) return json({ error: expErr.message }, 500)
  let expenses: any[] = ownEventExpenses || []

  // Period-mode rows: found only via their own allocations' event_id, never
  // the expense's own (see the long note above).
  const { data: periodAllocRows, error: periodAllocErr } = await supa
    .from("expense_allocations")
    .select("expense_id")
    .in("event_id", eventIds)
  if (periodAllocErr) return json({ error: periodAllocErr.message }, 500)
  const matchedIds = new Set(expenses.map((e: any) => e.id))
  const periodExpenseIds = [...new Set((periodAllocRows || []).map((a: any) => a.expense_id))]
    .filter((id: any) => !matchedIds.has(id))
  if (periodExpenseIds.length > 0) {
    const { data: periodExpenses, error: periodExpErr } = await supa
      .from("expenses")
      .select(EXPENSE_COLUMNS)
      .in("id", periodExpenseIds)
    if (periodExpErr) return json({ error: periodExpErr.message }, 500)
    expenses = expenses.concat(periodExpenses || [])
  }

  if (expenses.length === 0) return json([], 200)
  const expenseIds = [...new Set(expenses.map((e: any) => e.id))]
  const expenseById: Record<string, any> = {}
  expenses.forEach((e: any) => { expenseById[e.id] = e })

  // No department filter pushed into SQL here -- the real department for a
  // 'Decor' allocation is only knowable after resolving its sub-type prefix
  // below, so filtering happens in JS once that resolution is done.
  const { data: allocationsRaw, error: allocErr } = await supa
    .from("expense_allocations")
    .select("id, expense_id, department, department_id, amount_paise, remarks, expense_type_id, expense_sub_type_id, venue_id, sub_venue_id, source, event_id")
    .in("expense_id", expenseIds)
  if (allocErr) return json({ error: allocErr.message }, 500)
  if (!allocationsRaw || allocationsRaw.length === 0) return json([], 200)

  // A Period expense's own allocation rows can each point at a DIFFERENT
  // function -- possibly under a DIFFERENT contract entirely (see the note
  // above this function's own event_id/extra_event_ids): fetching "every
  // allocation of a matched expense" with no further check would leak a
  // sibling contract's rows into this contract's total. 00183's own fallback
  // convention applies per row: a NULL allocation.event_id means "use the
  // parent expense's own event_id" (always true for Single-date mode, which
  // is how its allocations already worked before this fix); a Period-mode
  // "Dept only" row (no function picked, see ExpenseForm.jsx) has NEITHER
  // set, so its effective event id is null and it correctly belongs to no
  // specific contract at all.
  const allocations = allocationsRaw.filter((a: any) => {
    const parent = expenseById[a.expense_id]
    const effectiveEventId = a.event_id != null ? a.event_id : (parent && parent.event_id)
    if (effectiveEventId == null) return false
    const key = String(effectiveEventId)
    if (ownIdStrSet.has(key)) return true
    return siblingIdStrSet.has(key) && siblingDepts.has(a.department)
  })
  if (allocations.length === 0) return json([], 200)

  // The event each LINE is for: the allocation's own event (a Period bill
  // sets it per line and leaves the bill's event_id empty), falling back to
  // the bill's event. Sent with its contract's details so a consumer can tell
  // which function -- and which department's contract -- a line sits on
  // (Decor Studio drops lines whose event is on an Entertainment contract).
  const lineEventId = (a: any) => {
    const parent = expenseById[a.expense_id]
    return a.event_id != null ? a.event_id : (parent ? parent.event_id : null)
  }
  const lineEventIds = [...new Set(allocations.map(lineEventId).filter((id: any) => id != null).map((id: any) => String(id)))]
  const lineEventById: Record<string, any> = {}
  if (lineEventIds.length > 0) {
    const { data: lineEvents, error: lineEvErr } = await supa
      .from("events")
      .select("id, contract_no, department, event_name, session, function_date, venue_name")
      .in("id", lineEventIds.map(Number))
    if (lineEvErr) return json({ error: lineEvErr.message }, 500)
    ;(lineEvents || []).forEach((e: any) => { lineEventById[String(e.id)] = e })
  }

  // Every UUID actor column on expenses, resolved to a name the same way
  // loggedBy (expenses.user_id) already was -- raw UUIDs aren't useful to a
  // consumer with no access to our profiles table.
  const ACTOR_COLS = ["user_id", "reviewed_by", "dept_approved_by", "penalized_by", "acknowledged_by", "checked_by", "tally_entered_by", "deleted_by"]
  const userIds = [...new Set(expenses.flatMap((e: any) => ACTOR_COLS.map((c) => e[c])).filter(Boolean))]
  const { data: profiles } = await supa.from("profiles").select("id, name").in("id", userIds)
  const nameById: Record<string, string> = {}
  ;(profiles || []).forEach((p: any) => { nameById[p.id] = p.name })
  const nameOf = (id: string | null) => (id ? (nameById[id] || null) : null)

  const subTypeIds = [...new Set(allocations.map((a: any) => a.expense_sub_type_id).filter(Boolean))]
  const { data: subTypes } = await supa.from("expense_sub_types").select("id, name").in("id", subTypeIds)
  const subTypeNameById: Record<string, string> = {}
  ;(subTypes || []).forEach((s: any) => { subTypeNameById[s.id] = s.name })

  const toAmount = (paise: unknown) => (paise == null ? null : Math.round(Number(paise)) / 100)

  // Receipt files as signed links (valid 1h) so IMS / Decor Studio can show
  // the bill photo itself, not just a storage path. Same list ExpenseDetail
  // shows: receipt_paths when set, else the single receipt_path. A signing
  // failure only drops the links -- the rest of the answer still goes out.
  const RECEIPT_URL_TTL = 60 * 60
  const isUrl = (p: string) => /^https?:\/\//i.test(p)
  const receiptListOf = (exp: any): string[] =>
    ((Array.isArray(exp.receipt_paths) && exp.receipt_paths.length > 0)
      ? exp.receipt_paths
      : (exp.receipt_path ? [exp.receipt_path] : []))
      .filter((p: any) => typeof p === "string" && p)
  const usedExpenseIds = new Set(allocations.map((a: any) => a.expense_id))
  const pathsToSign = [...new Set(
    expenses.filter((e: any) => usedExpenseIds.has(e.id)).flatMap(receiptListOf).filter((p) => !isUrl(p)),
  )]
  const receiptUrlByPath: Record<string, string> = {}
  if (pathsToSign.length > 0) {
    const { data: signed } = await supa.storage.from("receipts").createSignedUrls(pathsToSign, RECEIPT_URL_TTL)
    ;(signed || []).forEach((s: any) => { if (s && s.path && s.signedUrl) receiptUrlByPath[s.path] = s.signedUrl })
  }
  const receiptKind = (p: string) =>
    /\.(webm|ogg|mp3|wav|m4a)$/i.test(p) ? "voice" : /\.pdf$/i.test(p) ? "pdf" : "image"
  const receiptFilesOf = (exp: any) => receiptListOf(exp)
    .map((p) => ({ url: isUrl(p) ? p : (receiptUrlByPath[p] || null), kind: receiptKind(p.split("?")[0]) }))
    .filter((f) => f.url)

  // Item-purchase lines, cleaned up from metadata.item_receipts (or the older
  // single metadata.item_receipt). isNewItem = the item was not in inventory
  // when the expense was entered: the line still says matched_source 'new',
  // or it matched nothing and got its item created/linked later (linking
  // overwrites matched_source with the real store, so that is the only trace).
  const itemLinesOf = (exp: any): any[] => {
    const m = exp.metadata || {}
    if (Array.isArray(m.item_receipts)) return m.item_receipts.filter(Boolean)
    return m.item_receipt ? [m.item_receipt] : []
  }
  const idsBySource: Record<string, Set<number>> = { inventory: new Set(), catering_store: new Set() }
  expenses.filter((e: any) => usedExpenseIds.has(e.id)).flatMap(itemLinesOf).forEach((it: any) => {
    const id = Number(it.resulting_item_id || it.matched_item_id)
    if (id && idsBySource[it.matched_source]) idsBySource[it.matched_source].add(id)
  })
  const itemNameByKey: Record<string, string> = {}
  for (const [src, table] of [["inventory", "inventory_items"], ["catering_store", "catering_store_items"]]) {
    const ids = [...idsBySource[src]]
    if (ids.length === 0) continue
    const { data: rows } = await supa.from(table).select("id, name").in("id", ids)
    ;(rows || []).forEach((r: any) => { itemNameByKey[src + ":" + r.id] = r.name })
  }
  const itemsOf = (exp: any) => itemLinesOf(exp).map((it: any) => {
    const itemId = Number(it.resulting_item_id || it.matched_item_id) || null
    const source = it.matched_source === "new" ? null : (it.matched_source || null)
    const qty = it.qty_received != null ? Number(it.qty_received) : (it.qty != null ? Number(it.qty) : null)
    return {
      name: (source && itemId && itemNameByKey[source + ":" + itemId]) || (it.query || "").trim() || null,
      isNewItem: it.matched_source === "new" || (!it.matched_item_id && !!it.resulting_item_id),
      itemId,
      itemSource: source,
      qty,
      unit: it.unit || null,
      rate: toAmount(it.rate_paise),
      amount: toAmount(it.line_total_paise != null ? it.line_total_paise
        : (it.rate_paise != null && qty != null ? Math.round(qty * Number(it.rate_paise)) : null)),
      venueId: it.venue_id != null ? Number(it.venue_id) : null,
      notes: it.notes || null,
      status: it.cancel_reason ? "cancelled" : ((it.resulting_item_id || it.received_at) ? "received" : "pending"),
    }
  })

  const result = allocations.map((a: any) => {
    const exp = expenseById[a.expense_id] || {}
    const subTypeName = subTypeNameById[a.expense_sub_type_id] || ""
    const dashIdx = subTypeName.indexOf("-")
    const prefix = dashIdx > 0 ? subTypeName.slice(0, dashIdx).trim() : ""
    const suffix = dashIdx > 0 ? subTypeName.slice(dashIdx + 1).trim() : subTypeName
    const resolvedDept = a.department === "Decor"
      ? (DECOR_PREFIX_TO_DEPT[prefix] || DECOR_OTHERS_DEPT)
      : a.department
    return {
      // Unchanged from before.
      department: resolvedDept,
      amount: toAmount(a.amount_paise),
      date: exp.expense_date || null,
      loggedBy: nameOf(exp.user_id),

      // `label`'s two real values, split and un-merged.
      category: suffix || null,
      remarks: a.remarks || null,

      // expense_allocations, passed through as-is.
      allocationId: a.id,
      expenseId: a.expense_id,
      departmentId: a.department_id,
      expenseTypeId: a.expense_type_id,
      expenseSubTypeId: a.expense_sub_type_id,
      expenseSubTypeName: subTypeName || null,
      venueId: a.venue_id,
      subVenueId: a.sub_venue_id,
      allocationSource: a.source,

      // expenses, passed through as-is.
      userId: exp.user_id || null,
      description: exp.description,
      vendorName: exp.vendor_name,
      travelFrom: exp.travel_from,
      travelTo: exp.travel_to,
      travelMode: exp.travel_mode,
      status: exp.status,
      reviewedBy: nameOf(exp.reviewed_by),
      reviewedAt: exp.reviewed_at,
      deptApprovedBy: nameOf(exp.dept_approved_by),
      deptApprovedAt: exp.dept_approved_at,
      rejectionReason: exp.rejection_reason,
      flagReason: exp.flag_reason,
      penaltyAmount: toAmount(exp.penalty_paise),
      penalizedBy: nameOf(exp.penalized_by),
      penalizedAt: exp.penalized_at,
      acknowledgedBy: nameOf(exp.acknowledged_by),
      acknowledgedAt: exp.acknowledged_at,
      deductionType: exp.deduction_type,
      taxAmount: toAmount(exp.tax_paise),
      batchId: exp.batch_id,
      itemReceiptStatus: exp.item_receipt_status,
      receiptPath: exp.receipt_path,
      receiptPaths: exp.receipt_paths,
      // Ready-to-open links for the same files: [{ url, kind: "image" | "pdf" | "voice" }].
      receiptFiles: receiptFilesOf(exp),
      // Items bought on this expense: [{ name, isNewItem, itemId, itemSource,
      // qty, unit, rate, amount, venueId, notes, status }]; [] when none.
      items: itemsOf(exp),
      deletedAt: exp.deleted_at,
      deletedBy: nameOf(exp.deleted_by),
      deleteReason: exp.delete_reason,
      paymentCashAmount: toAmount(exp.payment_cash_paise),
      paymentCreditAmount: toAmount(exp.payment_credit_paise),
      paymentCreditMode: exp.payment_credit_mode,
      dueDate: exp.due_date,
      paymentCreditCashAmount: toAmount(exp.payment_credit_cash_paise),
      paymentCreditBankAmount: toAmount(exp.payment_credit_bank_paise),
      cashDueDate: exp.cash_due_date,
      bankDueDate: exp.bank_due_date,
      checkedBy: nameOf(exp.checked_by),
      checkedAt: exp.checked_at,
      tallyEnteredBy: nameOf(exp.tally_entered_by),
      tallyEnteredAt: exp.tally_entered_at,
      eventId: exp.event_id,
      extraEventIds: exp.extra_event_ids,
      metadata: exp.metadata,

      // This line's own event (see lineEventId above) and its contract.
      ...(() => {
        const id = lineEventId(a)
        const ev = id != null ? lineEventById[String(id)] : null
        return {
          allocationEventId: id ?? null,
          eventLmsDepartment: ev ? ev.department : null,
          eventContractNo: ev ? ev.contract_no : null,
          eventName: ev ? ev.event_name : null,
          eventSession: ev ? ev.session : null,
          eventDate: ev ? ev.function_date : null,
          venueName: ev ? ev.venue_name : null,
          // Pulled in from another department's contract of the same
          // function (the sibling rule above), not this contract's own.
          viaSiblingContract: id != null && !ownIdStrSet.has(String(id)),
        }
      })(),
      // expenses.expense_type_id/expense_sub_type_id are separate columns
      // from the allocation's own (above) -- kept distinct rather than
      // guessing they mean the same thing.
      expenseRecordExpenseTypeId: exp.expense_type_id,
      expenseRecordExpenseSubTypeId: exp.expense_sub_type_id,
    }
  }).filter((r: any) => !department || r.department === department)

  return json(result, 200)
})
