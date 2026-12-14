-- rpc_stock_summary cleared the 42702 ambiguous-column bug (00312) but then
-- hit a statement timeout (57014) on real data: the final SELECT ran six
-- correlated subqueries against the `period` CTE for every single key row
-- (purchase_in, req_out, transfer_in, transfer_out, other, closing each
-- re-filtered the whole CTE), instead of aggregating once. Replaced `period`
-- with `period_agg`, a single GROUP BY that computes all six sums per key in
-- one pass, then LEFT JOINed once. Same byte-for-byte body as 00305/00312
-- otherwise.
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
      COALESCE(public.fn_item_latest_rate(ki.item_id, ki.item_source),
               (CASE WHEN ki.item_source = 'catering_store' THEN (SELECT c.rate_paise FROM public.catering_store_items c WHERE c.id = ki.item_id)
                     ELSE (SELECT i.rate_paise FROM public.inventory_items i WHERE i.id = ki.item_id) END)) AS rate_paise
    FROM (SELECT DISTINCT keys.item_source, keys.item_id FROM keys) ki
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
