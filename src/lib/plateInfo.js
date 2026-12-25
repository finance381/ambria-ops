import { supabase, fetchAll } from './supabase'

// Mirrors ExtraPlateCollect.jsx's own per-event KPI math (its "Manage" tab
// summary tiles — Quota/Issued/Returned/Used/Extras) — summed here across
// every event tied to a requisition (event_ids), for a single aggregate
// figure for the whole period rather than one row per contract.
//
// Confirmed wrong before this fix: "extra" was being set to the full
// issued count instead of only the part beyond the quota, and "actual" was
// booking+charged instead of issued-returned — so an event where 325 plates
// were issued against a 325 quota and 34 came back unused (extras=0,
// used=291) was showing Extra=325 and Actual=325, both equal to the
// booking, with the 34 returned plates folded into a meaningless "balance"
// (issued-charged-returned) instead of being shown as what was returned.
export async function computePlateSummary(eventIds) {
  if (!eventIds || eventIds.length === 0) return null

  // all three reads need only the ids -- one round trip, not two in a row.
  // fetchAll (not a plain .select()) on each -- a large enough eventIds list
  // (e.g. every Venue/Catering function across a whole unfiltered export) can
  // itself produce more than one issue/collection row per event, past
  // PostgREST's default 1000-row page, which would otherwise truncate
  // silently and undercount Issued/Returned for whichever events sort last.
  // fetchAll throws on a query error (unlike the old plain .select(), which
  // just left res[*].data null) -- caught here so every caller's existing
  // contract (resolve null, never reject) still holds; none of them wrap
  // this call in its own .catch.
  var res
  try {
    res = await Promise.all([
      fetchAll(supabase.from('events_safe').select('id, total_plates').in('id', eventIds)),
      fetchAll(supabase.from('extra_plate_issues').select('event_id, plates_count, status').in('event_id', eventIds)),
      fetchAll(supabase.from('extra_plate_collections').select('event_id, plates_returned, status').in('event_id', eventIds)),
    ])
  } catch (e) {
    return null
  }
  var events = res[0] || []
  if (events.length === 0) return null
  var issues = res[1] || []
  var colls = res[2] || []

  var booking = 0, extra = 0, balance = 0, actual = 0, issuedTotal = 0
  // Per-event breakdown alongside the period total -- the report's "Linked
  // functions" cards show the aggregate by default and this on hover, so a
  // multi-function requisition can be read apart one contract at a time
  // without a second round trip through the same two tables.
  var byEvent = {}
  events.forEach(function (e) {
    var quota = e.total_plates || 0
    var issued = issues.filter(function (i) { return i.event_id === e.id && i.status === 'active' })
      .reduce(function (s, i) { return s + Number(i.plates_count || 0) }, 0)
    var returned = colls.filter(function (c) { return c.event_id === e.id && (!c.status || c.status === 'active') })
      .reduce(function (s, c) { return s + Number(c.plates_returned || 0) }, 0)
    var consumed = Math.max(0, issued - returned)
    var eventExtra = Math.max(0, consumed - quota)
    booking += quota
    balance += returned
    actual += consumed
    extra += eventExtra
    issuedTotal += issued
    byEvent[e.id] = { booking: quota, extra: eventExtra, balance: returned, actual: consumed, issued: issued }
  })

  return { booking: booking, extra: extra, balance: balance, actual: actual, issued: issuedTotal, byEvent: byEvent }
}
