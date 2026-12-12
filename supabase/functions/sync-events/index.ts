import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

// ═══ Per-department config ═══
const DEPARTMENTS = [
  {
    name: "Venue",
    endpoint: "get_venue_contract_information_list",
    body: { loggeduserid: "", search_venue_contract: "", priority_search: "", venue_datetype: "", source_search: "", venue_search: "", balance_pending: "", contract_venue_search: "", contract_assginee_search: "", leadtype_search: "", report_fac: "", fromdate: "", uptodated: "" },
    h: "fisc_", d: "fiscd_",
    entryNo: "fisc_entryno",
    entryBy: "fisc_entryby",
    leadDate: "fisc_entrydate",
    contactNo: "fisc_client_mobile",
    functionDate: "fiscd_function_date",
    funcCode: "fiscd_function_type",
    pax: "fiscd_pax_no",
    freePax: "fiscd_free_pax_no",
    extraPlate: "fiscd_extra_plate_charge",
    // LMS already computes these per Venue contract — see migration 00094.
    // Only present under this department's own fiscd_ fields, nowhere else.
    menuRate: "fiscd_menu_rate",
    venueValue: "fiscd_venue_value",
    decorLumpsum: "fiscd_decoration_lumpsum",
    entertainLumpsum: "fiscd_entertainment_lumpsum",
    // "Venue + Menu" -- confirmed directly against the live API (contract
    // #00568): fiscd_menu_value = 1132500, matching LMS's own UI exactly
    // under Catering Type "Venue + Menu" / Value. Distinct from
    // fiscd_menu_rate (the per-plate rate, already mapped above).
    menuValue: "fiscd_menu_value",
  },
  {
    name: "Catering",
    endpoint: "get_catering_contract_information_list",
    body: { loggeduserid: "", search_catering_contract: "", priority_search: "", cater_datetype: "", source_search: "", balance_pending: "", contract_catering_search: "", contract_assginee_search: "", leadtype_search: "", report_fac: "", fromdate: "", uptodated: "" },
    h: "chc_", d: "chcd_",
    entryNo: "chc_entry_no",
    entryBy: "chc_cater_entryby",
    leadDate: "chc_cater_entry_date",
    contactNo: "chc_contact_no",
    functionDate: "chcd_date",
    funcCode: "chcd_function",
    pax: "chcd_pax",
    freePax: "chcd_freepax",
    extraPlate: "chcd_extra_plate",
    menuRate: null, venueValue: null, decorLumpsum: null, entertainLumpsum: null, menuValue: null,
  },
  {
    name: "Decor",
    endpoint: "get_decor_contract_information_list",
    body: { loggeduserid: "", decor_search: "", source_search: "", lead_type_search: "", decor_venue_search: "", priority_search: "", fromdate: "", uptodated: "", decor_assginee_search: "", decor_status_search: "", search_date_type: "", visited_search: "", follow_dated: "" },
    h: "dhc_", d: "dhcd_",
    entryNo: "dhc_entry_no",
    entryBy: "dhc_decor_entryby",
    leadDate: "dhc_decor_entry_date",
    contactNo: "dhc_contact_no",
    functionDate: "dhcd_date",
    funcCode: "dhcd_function",
    pax: null,
    freePax: null,
    extraPlate: null,
    menuRate: null, venueValue: null, decorLumpsum: null, entertainLumpsum: null, menuValue: null,
  },
  {
    name: "Entertainment",
    endpoint: "get_entertain_contract_information_list",
    body: { loggeduserid: "", fromdate: "", uptodated: "", search_entertain_contract: "", source_search: "", contract_venue_searche: "", balance_pending: "", contract_assginee_search: "", entertain_datetype: "", leadtype_search: "", report_fac: "" },
    h: "ehc_", d: "ehcd_",
    entryNo: "ehc_entry_no",
    entryBy: "ehc_entertain_entryby",
    leadDate: "ehc_entertain_entry_date",
    contactNo: "ehc_contact_no",
    functionDate: "ehcd_date",
    funcCode: "ehcd_function",
    pax: null,
    freePax: null,
    extraPlate: null,
    menuRate: null, venueValue: null, decorLumpsum: null, entertainLumpsum: null, menuValue: null,
  },
]

const BASE_URL = "https://gyv.inqcrm.in/api/v1/processerp_api/"
const PAGE_SIZE = 10

const FUNC_NAMES: Record<string, string> = {
  "1": "RING CEREMONY", "2": "BIRTHDAY", "3": "WEDDING", "4": "RECEPTION",
  "5": "KUA POOJAN", "6": "ANNIVERSARY", "7": "LAGAN", "8": "SAGAN",
  "9": "COCKTAIL", "10": "RELIGIOUS", "11": "CORPORATE", "14": "HALDI",
  "15": "MEHENDI", "16": "ROKA CEREMONY", "17": "RESIDENTIAL WEDDING",
  "19": "KOTHI BOOKING", "20": "SANGEET", "21": "BABY SHOWER",
  "12": "PROPOSAL CEREMONY", "18": "DESTINATION WEDDING",
  "22": "ENGAGEMENT", "23": "TENDER", "24": "BARAT ASSEMBLY", "25": "HOUSE PARTY",
  "26": "LUNCH FUNCTION", "27": "BREAKFAST FUNCTION", "28": "DINNER FUNCTION", "29": "BREAKFAST", "30": "LUNCH",
  "31": "KITTY PARTY", "32": "RESTAURANT SALE", "33": "LOHRI",
  "34": "DIWALI PARTY", "35": "GET TOGETHER", "36": "MATA KI CHOWKI",
}

// LMS's Venue-contract API (get_venue_contract_information_list) has no
// usable sub-venue name field — confirmed directly against a live pull of
// every page: fiscd_venue2/fiscd_address2 (what every other department uses
// for this) don't exist on this endpoint at all, and fiscd_location_name is
// always blank. All it gives is a bare numeric fiscd_location_id. This is
// the same id -> name mapping already hand-maintained in our own
// quote_config ("lms_locations", edited via the Quote Calculator's own
// Location/Hall picker — see lms-push/index.ts's fisd_location_id, which
// writes these exact ids back into LMS the other direction), copied here
// so sync-events can resolve a name without a round trip to that table.
// Flat by design: every id below is unique across all four venues.
const VENUE_LOCATION_NAMES: Record<string, string> = {
  "21": "Amber Lawn + Glass House", "22": "Amber Lawn", "23": "Glass House",
  "24": "Carnelian Deck", "25": "Villa",
  "26": "Emerald Lawn", "27": "Emerald Lawn + Glass House",
  "28": "Emerald + Glass House + Alstonia", "29": "Alstonia Lawn",
  "30": "Glass House", "31": "Banana Tree Lawn", "32": "Villa",
  "41": "Banana Tree Lawn + Glasshouse + Emerald Lawn",
  "47": "Alstonia + Banana Tree Lawn", "53": "Emerald Lawn + Banana Tree Lawn",
  "36": "Aura Lawn + Pandal", "37": "Aura Lawn", "38": "Aura Pandal",
  "39": "Valencia Glass House", "40": "Villa", "46": "Valencia Glass House + Lawn",
  "51": "Valencia Swimming Pool + Lawn", "52": "Full Venue",
  "42": "Restaurant Cafe", "43": "Restro Lawn", "44": "Glass House",
  "45": "Restro Rooftop", "48": "Restro Lawn + Restro Glass House",
  "49": "Glass House Front Area", "50": "Glass House Back Area",
}

function normalizeVenue(venueName: string, department: string): string {
  const v = (venueName || "").toLowerCase().trim()
  if (v.indexOf("pushpanjali") !== -1) return "Ambria Pushpanjali"
  if (v.indexOf("manaktala") !== -1 || v.indexOf("emerald") !== -1) return "Ambria Manaktala"
  if (v.indexOf("exotica") !== -1) return "Ambria Exotica"
  if (v.indexOf("restro") !== -1) return "Ambria Restro"
  const dept = (department || "").toLowerCase().trim()
  if (dept.indexOf("catering") !== -1) return "Outdoor Catering"
  if (dept.indexOf("venue") !== -1) return "Outdoor Venue"
  if (dept.indexOf("entertainment") !== -1) return "Outdoor Entertainment"
  return "Outdoor Decor"
}

function safeInt(val: any): number {
  const n = Number(val)
  return isNaN(n) ? 0 : Math.round(n)
}

// LMS dates come as "2026-11-14" (Venue) or "16-Oct-2026" (Catering,
// Entertainment). Returns YYYY-MM-DD or null.
const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" }
function lmsDate(val: any): string | null {
  const v = String(val == null ? "" : val).trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10)
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(v)
  if (m && MONTHS[m[2].toLowerCase()]) return m[3] + "-" + MONTHS[m[2].toLowerCase()] + "-" + m[1].padStart(2, "0")
  return null
}

// LMS keys a function by function type + date + session (see mapRow), so
// editing any of the three in LMS (#00313: SAGAN Dinner -> LAGAN Lunch,
// #00537: WEDDING Lunch -> Dinner) arrives as a brand-new lms_event_id while
// the old one simply stops coming. The upsert then inserted a second row
// and left the old one live: an extra function everywhere, with expenses,
// challans, add-ons, Entered marks and manual rates stuck on the old row.
//
// Before the upsert, per contract seen this run: an existing live row LMS
// no longer sends + an incoming function Ops doesn't have yet = the same
// function, edited. Re-key the old row to the new id, so the upsert updates
// it in place -- its events.id (and everything linked to it) is kept.
// Pairs only when they clearly match (2 of type/date/session the same, or
// a lone old + lone new sharing at least one). Anything else is left to the
// existing stale flow (Sync Issues) -- a row merely missing from LMS's
// list is never touched here, since that alone pairs with nothing.
async function rekeyEditedFunctions(supa: any, depName: string, rows: any[]): Promise<number> {
  var sig = function (r: any) {
    var key = String(r.lms_event_id || "")
    var rest = key.slice(key.indexOf("_", depName.length + 1) + 1)   // "<code>-<date>-<session>"
    return { code: rest.split("-")[0] || "", date: lmsDate(r.function_date) || "", session: String(r.session || "").trim() }
  }
  var incoming: Record<string, any[]> = {}
  rows.forEach(function (r: any) {
    if (!r.contract_no || !r.function_date) return
    ;(incoming[r.contract_no] = incoming[r.contract_no] || []).push(r)
  })
  var contractNos = Object.keys(incoming)
  var incomingIds = new Set(rows.map(function (r: any) { return r.lms_event_id }))
  var existing: any[] = []
  for (var i = 0; i < contractNos.length; i += 200) {
    var q = await supa.from("events")
      .select("id, lms_event_id, contract_no, function_date, session")
      .eq("department", depName).in("contract_no", contractNos.slice(i, i + 200))
      .is("lms_cancelled_at", null).is("merged_into_id", null)
      .like("lms_event_id", depName + "_%")
    if (q.error) throw new Error("read: " + q.error.message)
    existing = existing.concat(q.data || [])
  }
  var existingIds = new Set(existing.map(function (r: any) { return r.lms_event_id }))
  var byContract: Record<string, any[]> = {}
  existing.forEach(function (r: any) { (byContract[r.contract_no] = byContract[r.contract_no] || []).push(r) })

  var moved = 0
  for (var c = 0; c < contractNos.length; c++) {
    var no = contractNos[c]
    var olds = (byContract[no] || []).filter(function (r: any) { return !incomingIds.has(r.lms_event_id) && r.function_date })
    var news = incoming[no].filter(function (r: any) { return !existingIds.has(r.lms_event_id) })
    if (!olds.length || !news.length) continue
    var pairs: any[] = []
    olds.forEach(function (o: any) {
      var so = sig(o)
      news.forEach(function (n: any) {
        var sn = sig(n)
        var score = (so.code === sn.code ? 1 : 0) + (so.date === sn.date ? 1 : 0) + (so.session === sn.session ? 1 : 0)
        pairs.push({ o: o, n: n, score: score })
      })
    })
    var lone = olds.length === 1 && news.length === 1
    pairs = pairs.filter(function (p: any) { return p.score >= 2 || (lone && p.score >= 1) })
      .sort(function (a: any, b: any) { return b.score - a.score })
    var usedO = new Set(), usedN = new Set()
    for (var k = 0; k < pairs.length; k++) {
      var p = pairs[k]
      if (usedO.has(p.o.id) || usedN.has(p.n.lms_event_id)) continue
      usedO.add(p.o.id); usedN.add(p.n.lms_event_id)
      // LMS has no stable function id, so a function deleted + another
      // added on the same contract looks just like an edit. When the
      // function TYPE changed (SAGAN -> LAGAN) the Entered mark is cleared
      // right here, so accounts re-check it in Tally rather than it riding
      // along onto what may be a different function. A date/session-only
      // change used to leave the mark alone -- it no longer does: this row
      // keeps its OLD function_date/session until the main upsert loop below
      // runs (only lms_event_id/lms_stale_exempt are touched here), so that
      // loop's own value comparison now catches a pure date/session edit too
      // (function_date/session are both in COMPARE_FIELDS) and clears it
      // there instead. The explicit clear below is kept for the typeChanged
      // case so it isn't solely dependent on that comparison also catching it
      // (e.g. via event_name) -- redundant with the main loop when it does,
      // harmless (idempotent) when it doesn't.
      var typeChanged = sig(p.o).code !== sig(p.n).code
      var patch: any = { lms_event_id: p.n.lms_event_id, lms_stale_exempt: false }
      if (typeChanged) { patch.tally_entered_by = null; patch.tally_entered_at = null }
      var up = await supa.from("events").update(patch)
        .eq("id", p.o.id).eq("lms_event_id", p.o.lms_event_id)
      if (up.error) { console.log(depName + " rekey " + p.o.lms_event_id + ": " + up.error.message); continue }
      console.log(depName + ": function edited in LMS, row " + p.o.id + " " + p.o.lms_event_id + " -> " + p.n.lms_event_id + (typeChanged ? " (function type changed: Entered mark cleared)" : ""))
      moved++
    }
  }
  return moved
}

function safePaise(val: any): number {
  const n = Number(val)
  return isNaN(n) ? 0 : Math.round(n * 100)
}

// Package/pricing figures (total/net package value, and the Venue
// contract's menu rate / venue rental / decor / entertainment split) used to
// run through safePackagePaise, which doubled safePaise's result on the
// theory that LMS stores these at half their real value (mirroring
// lms-push's own paiseToHalfRupees on the way in). Confirmed live against
// LMS's own Venue contract listing that this is wrong: LMS's own UI shows
// Decoration/Entertainment amounts (225000 / 17500) that already match what
// safePaise alone produces -- the halving assumption never held for these
// fields (if it ever held anywhere), and safePackagePaise was silently
// doubling every one of them. Removed; every package/pricing field below
// now goes through plain safePaise, same as everything else.

const FETCH_TIMEOUT_MS = 10000

async function fetchRetry(url: string, opts: RequestInit, retries = 1): Promise<Response> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    var controller = new AbortController()
    var timer = setTimeout(function() { controller.abort() }, FETCH_TIMEOUT_MS)
    try {
      var res = await fetch(url, Object.assign({}, opts, { signal: controller.signal }))
      clearTimeout(timer)
      if (res.ok || attempt === retries) return res
      if (res.status < 500) return res
      await new Promise(function(r) { setTimeout(r, 1000 * (attempt + 1)) })
    } catch (err) {
      clearTimeout(timer)
      if (attempt === retries) throw err
      await new Promise(function(r) { setTimeout(r, 1000 * (attempt + 1)) })
    }
  }
  throw new Error("fetchRetry exhausted")
}

function mapRow(e: any, dep: typeof DEPARTMENTS[0], lmsUserMap: Record<string, string>): any {
  const h = dep.h  // header prefix
  const d = dep.d  // detail prefix

  const entryNo = (e[dep.entryNo] || "").trim()
  // Third attempt at this key — the first two each fixed one failure mode
  // and opened another:
  //  1. headid (the CONTRACT's id, shared by every function under it) --
  //     collapsed a multi-function contract down to its last-seen function,
  //     because every sibling function landed on the identical key.
  //  2. e.id (LMS's own per-function-detail-row id) -- fixed #1, but it
  //     turns out LMS regenerates this id on a plain resave of a contract
  //     that didn't actually change (confirmed live: same contract, same
  //     function_date/session, old id cancelled and a brand new id synced
  //     two days later). Every resave orphaned that row's manually-entered
  //     data (tally_entered_by, manual_plate_rate_paise, ...) onto a now-
  //     cancelled row instead of updating it in place -- reported as
  //     previously-"entered" contracts reverting to "not entered".
  // function type + function date + session is stable across a resave (none
  // of the three change just because LMS re-persisted the row) while still
  // telling apart real siblings -- confirmed on 3 live multi-function
  // contracts, every sibling differed in at least one of these three.
  // Falls back to the old id/headid chain only when a row has no function
  // date at all to key on (no better signal exists for that case).
  const funcDate = (e[dep.functionDate] || "").trim()
  const funcSignature = funcDate
    ? (e[dep.funcCode] || "").trim() + "-" + funcDate + "-" + (e[d + "session"] || "").trim()
    : ""
  const detailId = funcSignature || e.id || e.headid || ""
  const entryById = dep.entryBy && e[dep.entryBy] ? String(e[dep.entryBy]).trim() : ""
  const createdName = entryById ? (lmsUserMap[entryById] || null) : null

  // Venue contracts carry no venue2/address2 at all (see VENUE_LOCATION_NAMES'
  // comment) — only a bare fiscd_location_id, resolved against that map.
  // Every other department keeps the existing venue2+address2 text, which
  // genuinely is populated for them (confirmed live for Catering).
  const location = dep.name === "Venue"
    ? (VENUE_LOCATION_NAMES[String(e.fiscd_location_id || "").trim()] || null)
    : (e[dep.d + "venue2"] ? ((e[dep.d + "venue2"] || "") + " " + (e[dep.d + "address2"] || "")).trim() || null : null)

  const totalAmtP = safePaise(e[h + "total_amt"] || 0)
  const venueMenuP = dep.menuValue ? safePaise(e[dep.menuValue] || 0) : null
  const venueRentalP = dep.venueValue ? safePaise(e[dep.venueValue] || 0) : null
  const decorAmtP = dep.decorLumpsum ? safePaise(e[dep.decorLumpsum] || 0) : null
  const entAmtP = dep.entertainLumpsum ? safePaise(e[dep.entertainLumpsum] || 0) : null
  // Only meaningful on a Venue contract — the other three departments never
  // populate venue_menu/venue_rental/decor/entertainment, so there's nothing
  // to net total_amt against (subtracting zero would just reproduce
  // total_amt itself, not a real addon figure).
  //
  // Previously left venue_rental (fiscd_venue_value) out of this subtraction
  // entirely — the one contract (#00568) this residual was confirmed against
  // happened to have no venue rental split, so the gap didn't show. Checked
  // live on contract #00863 (Ashish, Venue): total_amt 1,700,000 minus
  // (venue_menu 1,012,500 + decor 262,500) left a "residual" of 425,000 —
  // reported as a phantom addon in the UI even though LMS shows none — which
  // is exactly venue_rental_paise (425,000) on that same contract, to the
  // rupee. Netting it out here too.
  const addonsTotalP = venueMenuP != null
    ? totalAmtP - (venueMenuP + (venueRentalP || 0) + (decorAmtP || 0) + (entAmtP || 0))
    : null

  return {
    // Dedup key: Dept_EntryNo_DetailId (unique per function within a contract)
    lms_event_id: dep.name + "_" + entryNo + "_" + detailId,
    contract_no: entryNo || null,
    contract_date: e[h + "contract_date"] || null,
    // when the LEAD behind this contract came in (Analytics: lead -> conversion
    // for a period). LMS fills it for Venue/Catering/Entertainment; Decor's
    // dhc_decor_entry_date is always empty (checked Nov 2026, 0/702).
    lead_entry_date: lmsDate(e[dep.leadDate]),
    department: dep.name,
    contract_type: e[dep.d + "lead_type"] || null,
    venue_name: normalizeVenue(e.venue1 || "", dep.name),
    location: location,
    // Raw LMS values behind venue_name/location above, kept only so a later
    // sync can diff a real contract-level venue/location change (see
    // COMPARE_FIELDS below) without comparing the resolved display text,
    // which is derived through our own lookup tables and would false-flag on
    // a mapping-table edit instead of an actual LMS change. Venue contracts
    // key location by a stable numeric id; the other three departments
    // already have no lookup for location at all (location above is already
    // raw venue2+address2 text for them), so reuse that same value here.
    //
    // Deliberately NOT "|| null" -- an empty string here means "LMS has no
    // value, confirmed by a real sync", distinct from the column simply not
    // existing yet on a row synced before migration 00290. Collapsing both
    // to null would make the RAW_BASELINE_FIELDS skip below permanently treat
    // "LMS had nothing, then added a location" as "no baseline yet" and never
    // clear the mark for that case.
    lms_raw_venue1: (e.venue1 || "").trim(),
    lms_raw_location: dep.name === "Venue" ? String(e.fiscd_location_id || "").trim() : (location || ""),
    contact_person: null,
    contact_number: e[dep.contactNo] || null,
    event_name: (e.functionname || FUNC_NAMES[String(e[dep.funcCode])] || "").trim(),
    client_name: e[h + "guest_name"] || null,
    // Who actually gets invoiced -- can differ from the guest above (e.g. a
    // company, or a relative footing the bill). Print-receipt-only use for
    // now (generateCollectionReceiptPdf's "Client Name" field).
    billing_name: e[h + "billing_name"] || null,
    billing_address: e[h + "billing_address"] || null,
    session: e[d + "session"] || null,
    // Venue contracts carry only a numeric fiscd_menu code (e.g. "8") with
    // no fiscd_catering text field at all -- the actual menu name comes back
    // as a separate, already-resolved top-level "menuname" (confirmed live,
    // contract #00568: fiscd_menu "8" / menuname "Luxury Veg"). Catering
    // contracts have no menuname field, but chcd_catering is already real
    // text ("Veg"/"Non-veg") on that endpoint, so the existing fallback
    // chain still covers them.
    catering: e.menuname || e[d + "catering"] || e[d + "menu"] || null,
    // total_plates is the free quota (Extra Plate Collect charges only past
    // it) — confirmed the paying pax and free pax are additive on the
    // contract (150 pax + 10 free = 160 covered), not 10 carved out of 150.
    total_plates: dep.pax ? safeInt(e[dep.pax] || 0) + (dep.freePax ? safeInt(e[dep.freePax] || 0) : 0) : 0,
    complementary_plates: dep.freePax ? safeInt(e[dep.freePax] || 0) : 0,
    extra_plates_charge: dep.extraPlate ? safePaise(e[dep.extraPlate] || 0) : 0,
    balance_received: safePaise(e[h + "advance_cash"] || 0) + safePaise(e[h + "advance_chq"] || 0),
    balance_bank: 0,
    balance_amount: safePaise(e[h + "balance"] || 0),
    agreed_cash_paise: safePaise(e[h + "cash_part"] || 0),
    agreed_bank_paise: safePaise(e[h + "cheque"] || 0),
    tax_amount_paise: safePaise(e[h + "tax_amt"] || 0),
    lms_advance_cash_paise: safePaise(e[h + "advance_cash"] || 0),
    lms_advance_bank_paise: safePaise(e[h + "advance_chq"] || 0),
    created_user_name: createdName,
    created_by_lms_id: entryById ? safeInt(entryById) : null,
    synced_at: new Date().toISOString(),
    // New fields
    ppt_link: e.pptLink || null,
    pdf_link: e.pdfLink || null,
    secondary_contact: e[h + "secondary_mobileno"] || null,
    // Venue calls it fisc_enq_mode; Catering / Decor / Entertainment call it
    // <h>enquiry_mode (checked Nov 2026) -- reading only enq_mode left every
    // non-Venue contract's source blank
    enquiry_mode: e[h + "enq_mode"] || e[h + "enquiry_mode"] || null,
    priority: e[h + "priority"] || null,
    address: e[h + "address"] || null,
    function_date: e[dep.functionDate] || null,
    total_amount_paise: totalAmtP,
    net_amount_paise: safePaise(e[h + "net_amt"] || 0),
    // LMS-computed, Venue contracts only (see migration 00094) — null for
    // every other department, same convention as pax/freePax/extraPlate above.
    menu_rate_paise: dep.menuRate ? safePaise(e[dep.menuRate] || 0) : null,
    venue_rental_paise: venueRentalP,
    decor_amount_paise: decorAmtP,
    entertainment_amount_paise: entAmtP,
    // Confirmed directly against the live API (contract #00568):
    // fiscd_menu_value = 1132500, matching LMS's own UI exactly.
    venue_menu_paise: venueMenuP,
    // LMS's Venue contract UI shows an "Addons" column (e.g. "L.L.
    // (25000.0)"), but it isn't in this list endpoint's own response as a
    // distinct field -- checked live: fisc_addon exists but was empty on
    // the one contract confirmed to have a real addon in the UI, and a scan
    // of ~190 other live contracts found zero non-empty values either. It IS
    // recoverable as a residual though -- see addonsTotalP above for the
    // computation and what it's netted against. Not itemized (LMS doesn't
    // expose individual addon lines/labels this way, only the combined
    // effect on the grand total) -- surfaced as a single synthetic line so
    // the UI's existing Add-ons section at least shows the right total
    // instead of nothing.
    addons_json: addonsTotalP != null && addonsTotalP > 0
      ? [{ label: "Add-ons (LMS total, not itemized)", amount_paise: addonsTotalP }]
      : null,
    lms_head_id: safeInt(e.headid || e.id || 0) || null,
    // Any row LMS actively returns (uncancelled) this run is, by definition,
    // not cancelled -- clears a flag a previous run may have set if LMS
    // un-cancelled it since.
    lms_cancelled_at: null,
    // LMS's own "entered at full value" indicator -- when set, this
    // contract's package/total figures are NOT the usual half-value entry,
    // so Ambria Ops' own x2 reveal logic must skip doubling it (see
    // contractBalance.js's deriveAgreedCash and ContractList.jsx's package
    // breakdown). Confirmed present under every department's own header (h)
    // prefix: fisc_factor_0 / chc_factor_0 / dhc_factor_0 / ehc_factor_0.
    lms_full_value: e[h + "factor_0"] === "Y",
  }
}

// Notifies admin-configured subscribers (lms_sync_notification_subscribers)
// that new contracts were just synced in. Mirrors wa-webhook/index.ts's
// notifyInboxSubscribers: insert a reliable notifications row per
// subscriber, then a best-effort server-to-server call to send-push on top.
// One notification per sync run (not per contract) — a quiet period
// followed by a backlog of genuinely new contracts shouldn't flood anyone.
async function notifyNewContractsSynced(supa: any, SUPABASE_URL: string, SERVICE_ROLE: string, newRows: any[]) {
  var subsRes = await supa.from("lms_sync_notification_subscribers").select("user_id")
  var userIds = (subsRes.data || []).map(function (r: any) { return r.user_id })
  if (userIds.length === 0) return

  var byDept: Record<string, number> = {}
  newRows.forEach(function (r: any) { byDept[r.department] = (byDept[r.department] || 0) + 1 })
  var deptSummary = Object.keys(byDept).map(function (d) { return byDept[d] + " " + d }).join(", ")

  var title = newRows.length === 1 ? "New contract synced" : newRows.length + " new contracts synced"
  var body = newRows.length === 1
    ? (newRows[0].event_name || newRows[0].client_name || newRows[0].contract_no || "A new contract") + " (" + newRows[0].department + ")"
    : deptSummary
  // A single new contract has one obvious place to send the click — straight
  // to that row in the Contracts list, not just the tab in general. A batch
  // of several has no single target, so it still lands on the tab at large.
  var link = (newRows.length === 1 && newRows[0].id) ? ("contracts:" + newRows[0].id) : "events"

  for (var i = 0; i < userIds.length; i++) {
    var uid = userIds[i]
    var insRes = await supa.from("notifications").insert({
      user_id: uid, type: "lms_sync", title: title, body: body, link: link,
    })
    if (insRes.error) { console.log("sync-events: notification insert failed: " + insRes.error.message); continue }
    try {
      await fetch(SUPABASE_URL + "/functions/v1/send-push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + SERVICE_ROLE },
        body: JSON.stringify({ user_id: uid, title: title, body: body, link: link }),
      })
    } catch (pushErr) {
      console.log("sync-events: send-push call failed")
    }
  }
}

// Logs every stale-sweep cancellation to lms_sync_anomalies (durable history
// of this specific known LMS-side gap — see the big comment above the sweep
// itself) and notifies the same subscriber list as new-contract syncs, so an
// admin finds out within minutes instead of someone noticing by accident
// days later (as happened with contract #00773 -- cancelled, then missed by
// every sync for 6 days before anyone looked at it). A contract that's
// genuinely cancelled in LMS shows up here too; the admin screen is where
// that gets told apart from an actual LMS listing gap and dismissed.
async function notifyStaleAnomalies(supa: any, SUPABASE_URL: string, SERVICE_ROLE: string, staleRows: any[]) {
  var insRes = await supa.from("lms_sync_anomalies").insert(staleRows.map(function (r: any) {
    return {
      event_id: r.id, lms_event_id: r.lms_event_id, contract_no: r.contract_no,
      department: r.department, client_name: r.client_name, venue_name: r.venue_name,
      function_date: r.function_date,
    }
  }))
  if (insRes.error) { console.log("sync-events: lms_sync_anomalies insert failed: " + insRes.error.message); return }

  var subsRes = await supa.from("lms_sync_notification_subscribers").select("user_id")
  var userIds = (subsRes.data || []).map(function (r: any) { return r.user_id })
  if (userIds.length === 0) return

  var title = staleRows.length === 1 ? "A contract dropped out of LMS sync" : staleRows.length + " contracts dropped out of LMS sync"
  var body = staleRows.length === 1
    ? (staleRows[0].client_name || staleRows[0].contract_no || "A contract") + " (" + staleRows[0].department + ") — check Events → Sync Issues"
    : "Check Events → Sync Issues to review them"
  var link = "events:sync_issues"

  for (var i = 0; i < userIds.length; i++) {
    var uid = userIds[i]
    var insNotif = await supa.from("notifications").insert({
      user_id: uid, type: "lms_sync_anomaly", title: title, body: body, link: link,
    })
    if (insNotif.error) { console.log("sync-events: anomaly notification insert failed: " + insNotif.error.message); continue }
    try {
      await fetch(SUPABASE_URL + "/functions/v1/send-push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + SERVICE_ROLE },
        body: JSON.stringify({ user_id: uid, title: title, body: body, link: link }),
      })
    } catch (pushErr) {
      console.log("sync-events: anomaly send-push call failed")
    }
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  // Hoisted above the try block (LMS_SYNC_SAFETY_PATTERNS.md Rule 6) so a
  // run-log row can be written even when the run throws early -- a silent
  // 500 with nothing queryable afterward is exactly the "only a console.log
  // nobody's watching" gap that let a real problem run undetected before.
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  const supabase = createClient(supabaseUrl, supabaseKey)
  var syncStartedAt = new Date().toISOString()
  var isCron = false
  var triggeredByUserId: string | null = null

  async function logRun(status: string, extra: Record<string, unknown>) {
    try {
      var logRes = await supabase.from("lms_sync_runs").insert(Object.assign({
        started_at: syncStartedAt,
        finished_at: new Date().toISOString(),
        trigger_source: isCron ? "cron" : "manual",
        triggered_by: triggeredByUserId,
        status: status,
      }, extra))
      // supabase-js resolves a DB/RLS error rather than throwing it -- same
      // check already used for every other insert in this file (new-contract
      // and stale-anomaly notifications below). Missing this was its own
      // silent-failure risk: a run-log feature whose own writes fail quietly
      // defeats the point of building it.
      if (logRes.error) console.log("sync-events: run-log insert failed: " + logRes.error.message)
    } catch (logErr) {
      console.log("sync-events: run-log insert failed:", (logErr as Error).message)
    }
  }

  try {
    // Cron bypass — allow scheduled invocations via secret header (skips user auth)
    const cronSecret = req.headers.get("x-cron-secret")
    const cronExpected = Deno.env.get("SYNC_CRON_SECRET")
    isCron = !!(cronSecret && cronExpected && cronSecret === cronExpected)

    // Auth check — only admin/auditor can trigger
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    // Skip user role check for cron
    if (!isCron) {
      const userClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: authHeader } }
      })
      const { data: { user } } = await userClient.auth.getUser()
      if (!user) {
        return new Response(JSON.stringify({ error: "Invalid token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" }
        })
      }
      triggeredByUserId = user.id
      const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
      if (!profile || (profile.role !== "admin" && profile.role !== "auditor")) {
        return new Response(JSON.stringify({ error: "Admin only" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" }
        })
      }
    }

    const lmsUserId = Deno.env.get("LMS_USER_ID") || "1"
    let totalSynced = 0
    let totalFetched = 0
    const errors: string[] = []

    // Build LMS user id → profile name map (once per sync run)
    const { data: profileRows } = await supabase
      .from("profiles")
      .select("lms_user_id, name")
      .not("lms_user_id", "is", null)
    const lmsUserMap: Record<string, string> = {}
    ;(profileRows || []).forEach(function (p: any) {
      if (p.lms_user_id) lmsUserMap[String(p.lms_user_id)] = p.name
    })

    // Parallel sync all departments (syncStartedAt is set at the top of the
    // handler now, not here, so a run-log row reflects the true start time
    // even if something above this point throws first)

    async function syncDept(dep: typeof DEPARTMENTS[0]) {
      var result = { synced: 0, fetched: 0, stale: 0, errors: [] as string[], newRows: [] as any[], staleAnomalies: [] as any[] }
      var allRows: any[] = []
      // LMS's own positive cancellation signal -- rows carrying a non-empty
      // cancel_remarks are a real "this was cancelled in LMS" fact, unlike
      // a row merely being absent from the list (which LMS's own listing
      // bug can also cause -- see the stale-candidate block below).
      var explicitlyCancelledIds: string[] = []
      var page = 1

      while (true) {
        var reqBody = Object.assign({}, dep.body, { loggeduserid: lmsUserId, page_limit: String(page) })
        var lmsRes = await fetchRetry(BASE_URL + dep.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reqBody),
        })

        if (!lmsRes.ok) {
          result.errors.push(dep.name + ": HTTP " + lmsRes.status)
          break
        }

        var lmsData: any
        try {
          lmsData = await lmsRes.json()
        } catch (_) {
          result.errors.push(dep.name + ": invalid JSON page " + page)
          break
        }

        var contracts = lmsData.Contractinfo || []
        if (contracts.length === 0) break

        for (var ci = 0; ci < contracts.length; ci++) {
          var c = contracts[ci]
          var cancelRemarks = (c[dep.h + "cancel_remarks"] || "").trim()
          if (cancelRemarks) { explicitlyCancelledIds.push(mapRow(c, dep, lmsUserMap).lms_event_id); continue }
          allRows.push(mapRow(c, dep, lmsUserMap))
        }

        if (contracts.length < PAGE_SIZE) break
        page++
      }

      if (explicitlyCancelledIds.length > 0) {
        var { data: justCancelled } = await supabase
          .from("events")
          .update({ lms_cancelled_at: new Date().toISOString() })
          .in("lms_event_id", explicitlyCancelledIds)
          .is("lms_cancelled_at", null)
          .select("id")
        if (justCancelled && justCancelled.length > 0) {
          console.log(dep.name + ": " + justCancelled.length + " rows cancelled in LMS (cancel_remarks)")
        }
      }

      // Deduplicate — prefer row with function_date
      var seen = new Map()
      for (var ri = 0; ri < allRows.length; ri++) {
        var row = allRows[ri]
        var existing = seen.get(row.lms_event_id)
        if (!existing || (!existing.function_date && row.function_date)) {
          seen.set(row.lms_event_id, row)
        }
      }
      var uniqueRows = Array.from(seen.values())
      result.fetched = uniqueRows.length

      console.log(dep.name + ": " + allRows.length + " raw, " + uniqueRows.length + " unique (" + page + " pages)")

      // only on a clean, complete fetch -- see rekeyEditedFunctions
      if (result.errors.length === 0) {
        try {
          var rekeyed = await rekeyEditedFunctions(supabase, dep.name, uniqueRows)
          if (rekeyed) console.log(dep.name + ": " + rekeyed + " edited functions updated in place")
        } catch (rekeyErr) {
          console.log(dep.name + " rekey skipped: " + ((rekeyErr as Error).message || String(rekeyErr)))
        }
      }

      // Batch upsert — a pre-upsert existence check per chunk is what lets us
      // tell a genuinely new contract apart from an update to one we already
      // have (upsert's own response only reports a combined affected count).
      // select("*") (not just lms_event_id) so the same read also lets us
      // compare old vs incoming values below, to clear a live Entered mark
      // when LMS actually changed something on a contract we'd already
      // matched to Tally — see clearIds.
      for (var i = 0; i < uniqueRows.length; i += 200) {
        var chunk = uniqueRows.slice(i, i + 200)
        var chunkIds = chunk.map(function (r: any) { return r.lms_event_id })

        var { data: existingRows } = await supabase
          .from("events")
          .select("*")
          .in("lms_event_id", chunkIds)
        var existingByLms: Record<string, any> = {}
        ;(existingRows || []).forEach(function (r: any) { existingByLms[r.lms_event_id] = r })
        var existingSet = new Set(Object.keys(existingByLms))

        // Only compare fields that are LMS's own raw money/quantity/date data
        // -- deliberately NOT every mapRow key. Several mapRow fields are
        // derived through Ops' own lookup tables (normalizeVenue, FUNC_NAMES,
        // VENUE_LOCATION_NAMES, the lmsUserMap built from profiles above) --
        // comparing those would mass-clear every Entered contract the moment
        // one of those mappings changes (a code deploy, a venue rename, a
        // profiles.lms_user_id edit), even though nothing on the actual
        // contract moved. Only evaluated for rows that currently carry a
        // live Entered mark, since there's nothing to clear otherwise.
        // contract_date/function_date/lead_entry_date go through lmsDate()
        // on both sides first since LMS's raw date string and whatever got
        // stored on an earlier sync aren't guaranteed to be byte-identical
        // even when they mean the same day.
        var DATE_COMPARE_FIELDS: Record<string, boolean> = { contract_date: true, function_date: true, lead_entry_date: true }
        // lms_raw_venue1/lms_raw_location are new columns (00290) -- an
        // existing row synced before that migration has them null with no
        // real baseline yet. Comparing straight away would read every row's
        // very first null -> non-null transition as "LMS changed this", mass-
        // clearing every Entered contract on the first sync after deploy.
        // RAW_BASELINE_FIELDS skips the comparison (but not the write -- the
        // upsert below still stores the value) until a prior sync has
        // actually recorded one, same deploy-safety the exclusion of
        // venue_name/location itself is already relying on elsewhere.
        var RAW_BASELINE_FIELDS: Record<string, boolean> = { lms_raw_venue1: true, lms_raw_location: true }
        var COMPARE_FIELDS = [
          "contract_no", "contract_date", "lead_entry_date", "function_date", "session",
          "total_plates", "complementary_plates", "extra_plates_charge",
          "balance_received", "balance_amount", "agreed_cash_paise", "agreed_bank_paise",
          "tax_amount_paise", "lms_advance_cash_paise", "lms_advance_bank_paise",
          "total_amount_paise", "net_amount_paise", "menu_rate_paise", "venue_rental_paise",
          "decor_amount_paise", "entertainment_amount_paise", "venue_menu_paise",
          "addons_json", "lms_cancelled_at", "lms_raw_venue1", "lms_raw_location",
          "lms_full_value",
        ]
        var clearIds: number[] = []
        for (var ci1 = 0; ci1 < chunk.length; ci1++) {
          var incomingRow = chunk[ci1]
          var ex = existingByLms[incomingRow.lms_event_id]
          if (!ex || !ex.tally_entered_by) continue
          var changed = COMPARE_FIELDS.some(function (k: string) {
            var a = incomingRow[k], b = ex[k]
            if (RAW_BASELINE_FIELDS[k] && (b === undefined || b === null)) return false
            if (DATE_COMPARE_FIELDS[k]) return (lmsDate(a) || null) !== (lmsDate(b) || null)
            if (a && typeof a === "object") return JSON.stringify(a) !== JSON.stringify(b || null)
            return (a === undefined ? null : a) !== (b === undefined ? null : b)
          })
          if (changed) clearIds.push(ex.id)
        }

        var { data: upsertedRows, error, count } = await supabase
          .from("events")
          .upsert(chunk, { onConflict: "lms_event_id", count: "exact" })
          .select("id, lms_event_id")

        if (error) {
          console.log("Upsert error " + dep.name + " chunk " + i + ":", error.message)
          result.errors.push(dep.name + ": upsert - " + error.message)
        } else {
          result.synced += count || chunk.length
          // The upsert payload itself has no `id` (assigned by Postgres) — pull
          // it back off the upsert's own response so a single-new-contract
          // notification can deep-link straight to that row.
          var idByLms: Record<string, number> = {}
          ;(upsertedRows || []).forEach(function (r: any) { idByLms[r.lms_event_id] = r.id })
          for (var ci2 = 0; ci2 < chunk.length; ci2++) {
            if (!existingSet.has(chunk[ci2].lms_event_id)) {
              result.newRows.push(Object.assign({}, chunk[ci2], { id: idByLms[chunk[ci2].lms_event_id] }))
            }
          }

          if (clearIds.length > 0) {
            // A plain follow-up update, deliberately not folded into the
            // upsert's own payload: a batch upsert's generated SET clause
            // covers every key present on ANY row in the array, so adding
            // tally_entered_by only to the rows that need it would null it
            // out on every other row in the same chunk too.
            var clr = await supabase.from("events")
              .update({ tally_entered_by: null, tally_entered_at: null })
              .in("id", clearIds)
            if (clr.error) console.log(dep.name + ": clear tally_entered on change failed: " + clr.error.message)
            else console.log(dep.name + ": " + clearIds.length + " contract(s) changed in LMS, Entered mark cleared")
          }
        }
      }

      // Stale candidates — not touched by this sync, which (since this
      // department's fetch loop ran clean start to finish, see the
      // error-count guard below) normally means LMS genuinely cancelled or
      // removed them. But it is only ever an INFERENCE from absence, and
      // absence has a second, confirmed cause that has nothing to do with
      // real cancellation:
      //
      // Confirmed live (contract #00674 / Venue_00674_676, "Sanjay Kumar" /
      // HALDI, contract #00773, and others since): LMS's own list endpoint
      // returns 841 rows across 85 pages with only 784 distinct headids — 57
      // duplicates from the page window shifting under concurrent edits —
      // and a handful of contracts are simply never in that list at all, in
      // repeated independent scans minutes apart, while still fully visible
      // and editable in LMS's own UI. #00773 sat auto-cancelled by this
      // exact step for 6 days before anyone noticed, because absence used to
      // be treated as equivalent to a real cancellation.
      //
      // Genuine cancellation is now detected directly above, from LMS's own
      // cancel_remarks field — a real positive signal. This block no longer
      // touches lms_cancelled_at at all: it only flags a candidate into
      // lms_sync_anomalies for a human to confirm one way or the other in
      // Events -> Sync Issues (fn_resolve_lms_sync_anomaly). Only done when
      // the fetch had zero errors this run — a partial page failure would
      // make perfectly live contracts look stale just because we never
      // reached them. lms_stale_exempt (set via Dismiss on that screen) opts
      // a known-flaky contract out of repeat alerts; the grace window gives
      // a genuinely transient miss a few hours to self-recover before it's
      // even raised.
      var staleGraceCutoff = new Date(Date.parse(syncStartedAt) - 3 * 60 * 60 * 1000).toISOString()
      if (result.errors.length === 0) {
        var { data: candidateRows } = await supabase
          .from("events")
          .select("id, lms_event_id, contract_no, department, client_name, venue_name, function_date")
          .like("lms_event_id", dep.name + "_%")
          .lt("synced_at", staleGraceCutoff)
          .is("lms_cancelled_at", null)
          .eq("lms_stale_exempt", false)
        var candidates = candidateRows || []
        if (candidates.length > 0) {
          var { data: alreadyFlagged } = await supabase
            .from("lms_sync_anomalies")
            .select("lms_event_id")
            .in("lms_event_id", candidates.map(function (r: any) { return r.lms_event_id }))
            .is("resolved_at", null)
          var flaggedSet = new Set((alreadyFlagged || []).map(function (r: any) { return r.lms_event_id }))
          candidates = candidates.filter(function (r: any) { return !flaggedSet.has(r.lms_event_id) })
        }
        result.stale = candidates.length
        result.staleAnomalies = candidates
        if (result.stale > 0) {
          console.log(dep.name + ": " + result.stale + " rows missing from LMS's list, flagged for review")
        }
      }

      return result
    }

    var deptResults = await Promise.allSettled(DEPARTMENTS.map(function(dep) { return syncDept(dep) }))

    var allNewRows: any[] = []
    for (var di = 0; di < deptResults.length; di++) {
      var r = deptResults[di]
      if (r.status === "fulfilled") {
        totalSynced += r.value.synced
        totalFetched += r.value.fetched
        errors.push.apply(errors, r.value.errors)
        allNewRows.push.apply(allNewRows, r.value.newRows)
      } else {
        errors.push(DEPARTMENTS[di].name + ": " + r.reason)
      }
    }

    var staleTotal = deptResults.reduce(function(sum, r) { return sum + (r.status === "fulfilled" ? r.value.stale : 0) }, 0)
    console.log("Synced " + totalSynced + " of " + totalFetched + ", stale: " + staleTotal)

    if (allNewRows.length > 0) {
      try {
        await notifyNewContractsSynced(supabase, supabaseUrl, supabaseKey, allNewRows)
      } catch (notifyErr) {
        console.log("notifyNewContractsSynced failed:", (notifyErr as Error).message)
      }
    }

    var allStaleAnomalies: any[] = []
    for (var dj = 0; dj < deptResults.length; dj++) {
      var rj = deptResults[dj]
      if (rj.status === "fulfilled") allStaleAnomalies.push.apply(allStaleAnomalies, rj.value.staleAnomalies)
    }
    if (allStaleAnomalies.length > 0) {
      try {
        await notifyStaleAnomalies(supabase, supabaseUrl, supabaseKey, allStaleAnomalies)
      } catch (notifyErr) {
        console.log("notifyStaleAnomalies failed:", (notifyErr as Error).message)
      }
    }

    var deptSummary = DEPARTMENTS.map(function (dep, di) {
      var r = deptResults[di]
      if (r.status === "fulfilled") {
        return { department: dep.name, fetched: r.value.fetched, synced: r.value.synced, stale: r.value.stale, errors: r.value.errors }
      }
      return { department: dep.name, fetched: 0, synced: 0, stale: 0, errors: [String(r.reason)] }
    })
    await logRun(errors.length > 0 ? "errors" : "ok", {
      total_fetched: totalFetched,
      total_synced: totalSynced,
      total_stale: staleTotal,
      dept_summary: deptSummary,
      errors: errors.length > 0 ? errors : null,
    })

    return new Response(JSON.stringify({
      synced: totalSynced,
      total: totalFetched,
      stale: staleTotal || undefined,
      errors: errors.length > 0 ? errors : undefined,
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    })

  } catch (err) {
    // A thrown non-Error (e.g. a rejected promise with a plain string/object)
    // has no .message, which would otherwise store a blank `errors: [null]`
    // row -- fall back to the thrown value itself, stringified.
    var errMsg = (err instanceof Error) ? err.message : String(err)
    console.log("Function error:", errMsg)
    await logRun("error", { errors: [errMsg] })
    return new Response(JSON.stringify({ error: errMsg }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    })
  }
})