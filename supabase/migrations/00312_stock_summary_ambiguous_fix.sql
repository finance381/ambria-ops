-- rpc_stock_summary raised "column reference \"item_source\" is ambiguous"
-- (42702) on every real call once this went live, because its RETURNS TABLE
-- clause makes PL/pgSQL declare item_source/item_id/venue_id as OUT
-- variables inside the function body -- the inner
-- "FROM (SELECT DISTINCT item_source, item_id FROM keys) ki" subquery left
-- those two columns unqualified, which Postgres can no longer resolve
-- between the keys CTE and the OUT variables of the same name. It never
-- surfaced in manual testing because running the query body standalone (as
-- a plain SELECT, not inside this function) has no such variables to
-- collide with. Same byte-for-byte body as 00305, just qualifying those two
-- columns with the keys CTE.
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
  period AS (
    SELECT sm.item_source, sm.item_id, sm.venue_id, sm.movement_type, sm.leg, SUM(sm.qty) AS amt
    FROM public.stock_movements sm WHERE sm.business_date BETWEEN p_from AND p_to
    GROUP BY sm.item_source, sm.item_id, sm.venue_id, sm.movement_type, sm.leg
  ),
  -- Computed once per distinct item (not once per item+venue row, which
  -- re-ran fn_item_latest_rate's own scan over v_item_purchase_history for
  -- every venue of every item and risked a statement timeout). The catalog
  -- fallback columns are aliased -- RETURNS TABLE makes `rate_paise` an
  -- output variable, so an unqualified reference to a same-named column in
  -- a correlated subquery is ambiguous and fails on every call.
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
    COALESCE((SELECT SUM(p.amt) FROM period p WHERE p.item_source = k.item_source AND p.item_id = k.item_id AND p.venue_id IS NOT DISTINCT FROM k.venue_id AND p.movement_type = 'purchase'), 0) AS purchase_in,
    COALESCE(-(SELECT SUM(p.amt) FROM period p WHERE p.item_source = k.item_source AND p.item_id = k.item_id AND p.venue_id IS NOT DISTINCT FROM k.venue_id AND p.movement_type = 'requisition'), 0) AS req_out,
    COALESCE((SELECT SUM(p.amt) FROM period p WHERE p.item_source = k.item_source AND p.item_id = k.item_id AND p.venue_id IS NOT DISTINCT FROM k.venue_id AND p.movement_type = 'transfer' AND p.leg = 'in'), 0) AS transfer_in,
    COALESCE(-(SELECT SUM(p.amt) FROM period p WHERE p.item_source = k.item_source AND p.item_id = k.item_id AND p.venue_id IS NOT DISTINCT FROM k.venue_id AND p.movement_type = 'transfer' AND p.leg = 'out'), 0) AS transfer_out,
    COALESCE((SELECT SUM(p.amt) FROM period p WHERE p.item_source = k.item_source AND p.item_id = k.item_id AND p.venue_id IS NOT DISTINCT FROM k.venue_id AND p.movement_type NOT IN ('purchase', 'requisition', 'transfer')), 0) AS other,
    COALESCE(os.amt, 0) + COALESCE((SELECT SUM(p.amt) FROM period p WHERE p.item_source = k.item_source AND p.item_id = k.item_id AND p.venue_id IS NOT DISTINCT FROM k.venue_id), 0) AS closing,
    COALESCE(vl.live_qty, 0) AS live_qty,
    ir.rate_paise
  FROM keys k
  LEFT JOIN opening_sums os ON os.item_source = k.item_source AND os.item_id = k.item_id AND os.venue_id IS NOT DISTINCT FROM k.venue_id
  LEFT JOIN public.v_stock_live vl ON vl.item_source = k.item_source AND vl.item_id = k.item_id AND vl.venue_id IS NOT DISTINCT FROM k.venue_id
  LEFT JOIN item_rates ir ON ir.item_source = k.item_source AND ir.item_id = k.item_id
  ORDER BY k.item_source, k.item_id, k.venue_id NULLS FIRST;
END;
$function$;

NOTIFY pgrst, 'reload schema';
