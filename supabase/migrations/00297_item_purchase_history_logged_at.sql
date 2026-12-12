-- v_item_purchase_history's txn_date is a bare date (no time) by design --
-- Inventory Ledger (InventoryLedger.jsx) already works around this itself:
-- when two purchases land on the same calendar day, it breaks the tie by
-- "when the entry was logged" (a real timestamp it fetches separately via
-- extra joins to expenses/purchase_order_items/purchase_orders) rather than
-- leaving same-day rows in whatever order Postgres happened to return them.
--
-- Three other call sites of this view never got that fix and instead pick
-- a same-day "latest" by either (a) taking whichever row the DB returns
-- last for that day -- StoreRequisitionForm.jsx's "Last: Rs X" preview in
-- the Add Inventory search, and AdminItems.jsx's lastRateByItem map -- or
-- (b) ordering by txn_date alone with no secondary key at all --
-- ExpenseForm.jsx's loadLastPurchase. Both are non-deterministic on a
-- same-day tie and can disagree with the item's own true latest purchase
-- (and with each other, and with Inventory Ledger's answer for the same
-- item) -- this is the "Last: Rs 340" vs the real latest Rs 300 bug report.
--
-- Fix at the source: expose a real timestamp (logged_at) on the view
-- itself, so every consumer can order deterministically without
-- reimplementing Inventory Ledger's creator/logged-at joins. logged_at is
-- null exactly when txn_date is null (same COALESCE chain, just not cast
-- down to ::date), so ordering by it subsumes txn_date ordering with full
-- time precision instead of replacing it.

CREATE OR REPLACE VIEW public.v_item_purchase_history AS
 SELECT
        CASE
            WHEN poi._source = 'new'::text THEN COALESCE(poi.inventory_item_id, poi.cs_item_id)
            ELSE poi.item_id
        END AS item_id,
        CASE
            WHEN poi._source = 'catering_store'::text THEN 'catering_store'::text
            WHEN poi._source = 'inventory'::text THEN 'inventory'::text
            WHEN poi._source = 'new'::text AND poi.cs_item_id IS NOT NULL THEN 'catering_store'::text
            WHEN poi._source = 'new'::text AND poi.inventory_item_id IS NOT NULL THEN 'inventory'::text
            ELSE NULL::text
        END AS item_source,
    poi.vendor_name,
    poi.actual_qty AS qty,
    poi.unit,
    poi.vendor_rate_paise AS rate_paise,
    COALESCE(poi.actual_cost_paise, (poi.actual_qty * poi.vendor_rate_paise::numeric)::bigint) AS amount_paise,
    COALESCE(poi.purchased_at::date, poi.received_at::date) AS txn_date,
    COALESCE(poi.purchased_at, poi.received_at) AS logged_at,
    'po'::text AS source_type,
    poi.id::text AS source_id,
    'PO #'::text || "substring"(poi.po_id::text, 1, 8) AS source_ref
   FROM purchase_order_items poi
  WHERE (poi.status = ANY (ARRAY['purchased'::text, 'received'::text])) AND ((poi._source = ANY (ARRAY['inventory'::text, 'catering_store'::text])) AND poi.item_id IS NOT NULL OR poi._source = 'new'::text AND (poi.inventory_item_id IS NOT NULL OR poi.cs_item_id IS NOT NULL))
UNION ALL
 SELECT COALESCE((ir.value ->> 'matched_item_id'::text)::bigint, (ir.value ->> 'resulting_item_id'::text)::bigint) AS item_id,
    ir.value ->> 'matched_source'::text AS item_source,
    e.vendor_name,
    COALESCE((ir.value ->> 'qty_received'::text)::numeric, (ir.value ->> 'qty'::text)::numeric) AS qty,
    ir.value ->> 'unit'::text AS unit,
    (ir.value ->> 'rate_paise'::text)::bigint AS rate_paise,
    CASE
        WHEN (ir.value ->> 'rate_paise'::text) IS NOT NULL
          THEN ROUND(COALESCE((ir.value ->> 'qty_received'::text)::numeric, (ir.value ->> 'qty'::text)::numeric) * (ir.value ->> 'rate_paise'::text)::numeric)::bigint
        ELSE (ir.value ->> 'line_total_paise'::text)::bigint
    END AS amount_paise,
    COALESCE(e.expense_date, e.created_at::date) AS txn_date,
    e.created_at AS logged_at,
    'expense'::text AS source_type,
    e.id::text AS source_id,
    'Exp #'::text || e.id::text AS source_ref
   FROM expenses e
     CROSS JOIN LATERAL jsonb_array_elements(e.metadata -> 'item_receipts'::text) ir(value)
  WHERE e.deleted_at IS NULL AND e.metadata ? 'item_receipts'::text AND jsonb_typeof(e.metadata -> 'item_receipts'::text) = 'array'::text
    AND COALESCE(ir.value ->> 'matched_item_id'::text, ir.value ->> 'resulting_item_id'::text) IS NOT NULL
    AND ((ir.value ->> 'matched_source'::text) = ANY (ARRAY['inventory'::text, 'catering_store'::text]));

-- fn_item_latest_rate: same same-day non-determinism as the client call
-- sites above, just server-side -- tie-broken on source_id's text ordering
-- alone (so a same-day PO item row could still beat a later-logged expense
-- row, or vice versa, depending on nothing meaningful). logged_at DESC now
-- goes first; source_id DESC stays as the final tie-break for the
-- vanishingly rare case of two rows sharing one timestamp, unchanged from
-- before.
CREATE OR REPLACE FUNCTION public.fn_item_latest_rate(p_item_id bigint, p_item_source text)
 RETURNS bigint
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $$
  SELECT COALESCE(
    (SELECT rate_paise
     FROM public.v_item_purchase_history
     WHERE item_id = p_item_id AND item_source = p_item_source AND rate_paise IS NOT NULL
     ORDER BY logged_at DESC NULLS LAST, source_id DESC
     LIMIT 1),
    (SELECT rate_paise
     FROM public.stock_batches
     WHERE item_id = p_item_id AND item_source = p_item_source AND rate_paise IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1)
  )
$$;

NOTIFY pgrst, 'reload schema';
