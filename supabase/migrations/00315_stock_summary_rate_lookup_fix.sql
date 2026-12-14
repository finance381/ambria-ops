-- Still timing out after 00313/00314: the real dominant cost was
-- item_rates calling fn_item_latest_rate(item_id, item_source) once per
-- distinct catalog item. That function scans v_item_purchase_history in
-- full on every call (a view unioning purchase_order_items with a
-- jsonb_array_elements expansion over every expense's item_receipts, with
-- no indexable item_id -- it's a computed CASE expression, so Postgres has
-- nothing to push the WHERE item_id = ... filter into). With a few
-- thousand catalog items, that's a few thousand full scans of that view in
-- a single rpc_stock_summary call. Replaced with one DISTINCT ON scan of
-- the view (and of stock_batches, fn_item_latest_rate's own fallback),
-- joined once -- same tie-break order as the live fn_item_latest_rate
-- (00298): txn_date, then logged_at, then source_id, each DESC. Same
-- byte-for-byte body as 00305/00313 otherwise.
CREATE OR REPLACE FUNCTION public.rpc_stock_summary(p_from date, p_to date)
RETURNS TABLE(
  item_source text, item_id bigint, venue_id integer,
  opening numeric, purchase_in numeric, req_out numeric, transfer_in numeric, transfer_out numeric, other numeric,
  closing numeric, live_qty numeric, rate_paise bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
STABLE
AS $function$
BEGIN
  IF NOT user_can('finance.ledgers.inventory') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

  RETURN QUERY
  WITH keys AS (
    SELECT DISTINCT sm.item_source, sm.item_id, sm.venue_id FROM public.stock_movements sm
    UNION
    SELECT vl.item_source, vl.item_id, vl.venue_id FROM public.v_stock_live vl
  ),
  opening_sums AS (
    SELECT sm.item_source, sm.item_id, sm.venue_id, SUM(sm.qty) AS amt
    FROM public.stock_movements sm WHERE sm.business_date < p_from
    GROUP BY sm.item_source, sm.item_id, sm.venue_id
  ),
  period_agg AS (
    SELECT sm.item_source, sm.item_id, sm.venue_id,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'purchase') AS purchase_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'requisition') AS req_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'transfer' AND sm.leg = 'in') AS transfer_in_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'transfer' AND sm.leg = 'out') AS transfer_out_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type NOT IN ('purchase', 'requisition', 'transfer')) AS other_amt,
      SUM(sm.qty) AS net_amt
    FROM public.stock_movements sm WHERE sm.business_date BETWEEN p_from AND p_to
    GROUP BY sm.item_source, sm.item_id, sm.venue_id
  ),
  item_rates AS (
    SELECT ki.item_source, ki.item_id,
      COALESCE(vph_best.rate_paise, sb_best.rate_paise,
               (CASE WHEN ki.item_source = 'catering_store' THEN cs.rate_paise ELSE inv.rate_paise END)) AS rate_paise
    FROM (SELECT DISTINCT keys.item_source, keys.item_id FROM keys) ki
    LEFT JOIN (
      SELECT DISTINCT ON (v.item_source, v.item_id) v.item_source, v.item_id, v.rate_paise
      FROM public.v_item_purchase_history v
      WHERE v.rate_paise IS NOT NULL
      ORDER BY v.item_source, v.item_id, v.txn_date DESC NULLS LAST, v.logged_at DESC NULLS LAST, v.source_id DESC
    ) vph_best ON vph_best.item_source = ki.item_source AND vph_best.item_id = ki.item_id
    LEFT JOIN (
      SELECT DISTINCT ON (sb.item_source, sb.item_id) sb.item_source, sb.item_id, sb.rate_paise
      FROM public.stock_batches sb
      WHERE sb.rate_paise IS NOT NULL
      ORDER BY sb.item_source, sb.item_id, sb.created_at DESC
    ) sb_best ON sb_best.item_source = ki.item_source AND sb_best.item_id = ki.item_id
    LEFT JOIN public.catering_store_items cs ON ki.item_source = 'catering_store' AND cs.id = ki.item_id
    LEFT JOIN public.inventory_items inv ON ki.item_source = 'inventory' AND inv.id = ki.item_id
  )
  SELECT
    k.item_source, k.item_id, k.venue_id,
    COALESCE(os.amt, 0) AS opening,
    COALESCE(pa.purchase_amt, 0) AS purchase_in,
    COALESCE(-pa.req_amt, 0) AS req_out,
    COALESCE(pa.transfer_in_amt, 0) AS transfer_in,
    COALESCE(-pa.transfer_out_amt, 0) AS transfer_out,
    COALESCE(pa.other_amt, 0) AS other,
    COALESCE(os.amt, 0) + COALESCE(pa.net_amt, 0) AS closing,
    COALESCE(vl.live_qty, 0) AS live_qty,
    ir.rate_paise
  FROM keys k
  LEFT JOIN opening_sums os ON os.item_source = k.item_source AND os.item_id = k.item_id AND os.venue_id IS NOT DISTINCT FROM k.venue_id
  LEFT JOIN period_agg pa ON pa.item_source = k.item_source AND pa.item_id = k.item_id AND pa.venue_id IS NOT DISTINCT FROM k.venue_id
  LEFT JOIN public.v_stock_live vl ON vl.item_source = k.item_source AND vl.item_id = k.item_id AND vl.venue_id IS NOT DISTINCT FROM k.venue_id
  LEFT JOIN item_rates ir ON ir.item_source = k.item_source AND ir.item_id = k.item_id
  ORDER BY k.item_source, k.item_id, k.venue_id NULLS FIRST;
END;
$function$;

NOTIFY pgrst, 'reload schema';
