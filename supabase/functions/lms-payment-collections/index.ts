// supabase/functions/lms-payment-collections/index.ts
// Read-only proxy to LMS's get_all_payment_collection (GYV_NEW_API_7_OCT_26.txt,
// API #2) — lets the Wallet's Collect flow show what LMS itself already has on
// record for a contract (collected by anyone, through any channel) alongside
// our own fn_event_balance figure, which only ever reflects collections made
// through Ambria Ops' own wallet. Kept server-side (not called directly from
// the browser) so the LMS host/path stays out of client code, same reasoning
// as every other LMS call in this codebase (sync-events, lms-push).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })

  try {
    const authHeader = req.headers.get("authorization")
    if (!authHeader) throw new Error("No auth header")

    const authClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    )
    const { data: { user }, error: authErr } = await authClient.auth.getUser()
    if (authErr || !user) throw new Error("Unauthorized")

    const body = await req.json().catch(() => ({}))
    const contractNo = (body.contract_no || "").toString().trim()

    // Bulk mode: one LMS call covering every contract/department at once,
    // grouped into a lookup map, for callers (the Contracts tab's export)
    // that need LMS-reconciled money for hundreds of contracts without
    // hundreds of sequential per-contract calls. Confirmed live against the
    // real API: pr_order_no is the contract number (matches events.contract_no
    // exactly, zero-padded) and pr_customer_name is the department, lowercase
    // ("venue"/"catering"/"decor"/"entertainment") -- NOT a guest name despite
    // the field name; the real guest name is LMS's separate `guestname` field.
    if (body.bulk === true) {
      const lmsBaseB = Deno.env.get("LMS_API_BASE") || "https://gyv.inqcrm.in"
      const lmsUserB = Deno.env.get("LMS_API_USER") || Deno.env.get("LMS_USER_ID") || "1"
      function lmsDateB(d: Date): string {
        const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]
        return String(d.getDate()).padStart(2, "0") + "-" + months[d.getMonth()] + "-" + d.getFullYear()
      }
      // Same window as the single-contract path below, for consistency.
      const todayB = new Date()
      const fromDateB = new Date(todayB); fromDateB.setFullYear(fromDateB.getFullYear() - 2)
      const uptoDateB = new Date(todayB); uptoDateB.setDate(uptoDateB.getDate() + 14)

      const bulkRes = await fetch(lmsBaseB + "/api/v1/createcommon_api/get_all_payment_collection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pay_contractno: "",
          pay_from_date: lmsDateB(fromDateB),
          pay_pay_upto: lmsDateB(uptoDateB),
          pay_pay_mode: "",
          pay_pay_dept: "",
          pay_pay_user: "",
          pay_guest_filter: "",
          pay_perpage: "",
          loggeduserid: lmsUserB,
        }),
      })
      if (!bulkRes.ok) throw new Error("LMS request failed: HTTP " + bulkRes.status)
      const bulkData = await bulkRes.json().catch(() => ({}))
      const rawRows = Array.isArray(bulkData.data) ? bulkData.data : []

      // Keyed "<contract_no>|<department>", department lowercased -- NOT how
      // events.department is itself stored (title-case, "Venue"/"Decor"/etc
      // -- see sync-events), it's lowercased here only so it matches
      // lmsBulkLookup's own lowercasing of whatever department the caller
      // passes in (contractBalance.js). Same cancel-exclusion (trim+uppercase,
      // matching isLmsRowCancelled's own convention) and cash/bank paise-
      // conversion rules as the single-contract mapper below.
      const map: Record<string, { cash_paise: number; bank_paise: number }> = {}
      for (const r of rawRows) {
        if (String(r.pr_status || "").trim().toUpperCase() === "C") continue
        const orderNo = String(r.pr_order_no || "").trim()
        const dept = String(r.pr_customer_name || "").trim().toLowerCase()
        if (!orderNo || !dept) continue
        const key = orderNo + "|" + dept
        const isCash = String(r.pr_paymode || "").toLowerCase().indexOf("cash") !== -1
        const paise = Math.round(Number(r.pr_netamount || 0) * (isCash ? 10 : 100))
        if (!map[key]) map[key] = { cash_paise: 0, bank_paise: 0 }
        if (isCash) map[key].cash_paise += paise
        else map[key].bank_paise += paise
      }

      return new Response(
        JSON.stringify({ map, raw_count: rawRows.length }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      )
    }
    if (!contractNo) throw new Error("Missing contract_no")
    // LMS numbers each department's contracts in its own sequence (see
    // sync-events: Venue/Decor/Catering/Entertainment each hit a separate
    // get_*_contract_information_list endpoint) — contract_no is NOT unique
    // across departments. Without a department filter, get_all_payment_collection
    // matches pay_contractno against every department's records, so a Decor
    // contract and an unrelated Venue contract sharing the same number both
    // come back. Passed through from the caller's own events.department.
    const department = (body.department || "").toString().trim()

    const lmsBase = Deno.env.get("LMS_API_BASE") || "https://gyv.inqcrm.in"
    const lmsUser = Deno.env.get("LMS_API_USER") || Deno.env.get("LMS_USER_ID") || "1"

    // Confirmed by hand against the live API: pay_contractno alone returns
    // nothing, even for a contract with real records — this endpoint silently
    // requires a non-empty date range to actually apply the contract filter.
    // A booking's advance can land months before the event and a final
    // settlement after it, so the window needs real margin on both sides
    // rather than hugging the event date.
    function lmsDate(d: Date): string {
      const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]
      return String(d.getDate()).padStart(2, "0") + "-" + months[d.getMonth()] + "-" + d.getFullYear()
    }
    const today = new Date()
    const fromDate = new Date(today); fromDate.setFullYear(fromDate.getFullYear() - 2)
    const uptoDate = new Date(today); uptoDate.setDate(uptoDate.getDate() + 14)

    const lmsRes = await fetch(lmsBase + "/api/v1/createcommon_api/get_all_payment_collection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pay_contractno: contractNo,
        pay_from_date: lmsDate(fromDate),
        pay_pay_upto: lmsDate(uptoDate),
        pay_pay_mode: "",
        pay_pay_dept: department,
        pay_pay_user: "",
        pay_guest_filter: "",
        pay_perpage: "",
        loggeduserid: lmsUser,
      }),
    })
    if (!lmsRes.ok) throw new Error("LMS request failed: HTTP " + lmsRes.status)
    const lmsData = await lmsRes.json().catch(() => ({}))

    // LMS reports amounts as plain rupee decimals ("25000.0") — converted to
    // paise here so this matches the unit every other figure in Ambria Ops
    // already uses (formatPoints et al. all expect paise).
    //
    // Ambria Ops' own cash figures are always stored at a tenth of the real
    // amount (the wallet, event_ledger — "cash ×10" toggles everywhere
    // reveal the true one from that stored value). LMS's own API reports the
    // real, un-hidden rupee amount for cash, so it's divided by 10 here, once,
    // at the source — the same ×10 toggles already used for every other cash
    // figure then reveal the true amount for these rows too, with no special
    // casing needed anywhere that reads this response.
    const rows = Array.isArray(lmsData.data) ? lmsData.data : []
    const mapped = rows.map(function (r: any) {
      const isCash = String(r.pr_paymode || "").toLowerCase().indexOf("cash") !== -1
      return {
        receive_id: r.pr_receive_id || null,
        date: r.pr_date || null,
        amount_paise: Math.round(Number(r.pr_amount || 0) * (isCash ? 10 : 100)),
        deduct_paise: Math.round(Number(r.pr_deduct || 0) * (isCash ? 10 : 100)),
        net_amount_paise: Math.round(Number(r.pr_netamount || 0) * (isCash ? 10 : 100)),
        pay_mode: r.pr_paymode || null,
        receive_type: r.pr_receive_typ || null,
        remarks: r.pr_remarks || null,
        status: r.pr_status || null,
        // "C" = cancelled (confirmed against the live API: a corrected/mis-entered
        // collection keeps its row with pr_status flipped to "C" and this remark
        // explaining why, rather than being deleted or paired with a reversal
        // entry — unlike Ambria Ops' own wallet cancellations). Every consumer of
        // this data must exclude a cancelled row from any money total; it's kept
        // in the list (not filtered out here) only so it can still be shown,
        // struck through, for audit purposes.
        cancel_remarks: r.pr_cancel_remarks || null,
        guest_name: r.guestname || null,
        entry_by: r.entryby || null,
        order_no: r.pr_order_no || null,
        receipt_url: r.attachpath || null,
      }
    })

    // These rows now show up in EventLedger's own Transactions tab, where
    // they can be marked Checked/Entered the same as a real wallet
    // collection — that state lives in lms_payment_marks, keyed by receive_id.
    const receiveIds = mapped.map(function (m: any) { return m.receive_id }).filter(Boolean)
    if (receiveIds.length > 0) {
      const { data: marks } = await authClient
        .from("lms_payment_marks")
        .select("receive_id, checked_by, checked_at, tally_entered_by, tally_entered_at")
        .in("receive_id", receiveIds)
      const markById: Record<string, any> = {}
      ;(marks || []).forEach(function (m: any) { markById[m.receive_id] = m })
      mapped.forEach(function (m: any) {
        const mark = markById[m.receive_id]
        m.checked_by = mark ? mark.checked_by : null
        m.checked_at = mark ? mark.checked_at : null
        m.tally_entered_by = mark ? mark.tally_entered_by : null
        m.tally_entered_at = mark ? mark.tally_entered_at : null
      })
    }

    return new Response(
      JSON.stringify({ data: mapped }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
  } catch (e) {
    console.error("lms-payment-collections error:", e.message)
    return new Response(
      JSON.stringify({ error: e.message }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
  }
})
