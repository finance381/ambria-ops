-- Stock Summary: add a sub-category filter, a server-side item-name search,
-- and an item image (for the thumbnail next to the name). A new input
-- parameter changes the function's argument-type signature even with
-- defaults, which would otherwise leave an ambiguous overload for
-- PostgREST -- drop the old signature first, as 00316 already noted.
DROP FUNCTION IF EXISTS public.rpc_stock_summary(date, date, boolean, integer[], boolean, text[], text[], boolean, integer, integer);

CREATE OR REPLACE FUNCTION public.rpc_stock_summary(
  p_from date,
  p_to date,
  p_venue_filter_active boolean DEFAULT false,
  p_venue_ids integer[] DEFAULT '{}'::integer[],
  p_include_unassigned boolean DEFAULT true,
  p_dept_names text[] DEFAULT NULL,
  p_cat_names text[] DEFAULT NULL,
  p_hide_zero boolean DEFAULT true,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0,
  p_subcat_names text[] DEFAULT NULL,
  p_search text DEFAULT NULL
)
RETURNS TABLE(
  item_source text, item_id bigint, item_name text, image_path text, unit text, dept text, cat text, subcat text,
  opening numeric, purchase_in numeric, req_out numeric, transfer_in numeric, transfer_out numeric, other numeric,
  closing numeric, live_qty numeric, rate_paise bigint,
  venues jsonb, total_count bigint, grand_total_paise bigint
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
    SELECT DISTINCT sm.item_source, sm.item_id, sm.venue_id
    FROM public.stock_movements sm
    WHERE NOT p_venue_filter_active
       OR sm.venue_id = ANY(p_venue_ids)
       OR (sm.venue_id IS NULL AND p_include_unassigned)
    UNION
    SELECT vl.item_source, vl.item_id, vl.venue_id
    FROM public.v_stock_live vl
    WHERE NOT p_venue_filter_active
       OR vl.venue_id = ANY(p_venue_ids)
       OR (vl.venue_id IS NULL AND p_include_unassigned)
  ),
  opening_sums AS (
    SELECT sm.item_source, sm.item_id, sm.venue_id, SUM(sm.qty) AS amt
    FROM public.stock_movements sm
    WHERE sm.business_date < p_from
      AND (NOT p_venue_filter_active
           OR sm.venue_id = ANY(p_venue_ids)
           OR (sm.venue_id IS NULL AND p_include_unassigned))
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
    FROM public.stock_movements sm
    WHERE sm.business_date BETWEEN p_from AND p_to
      AND (NOT p_venue_filter_active
           OR sm.venue_id = ANY(p_venue_ids)
           OR (sm.venue_id IS NULL AND p_include_unassigned))
    GROUP BY sm.item_source, sm.item_id, sm.venue_id
  ),
  -- One row per (item, venue) in scope -- feeds both the item-level rollup
  -- below and the per-item venue breakdown jsonb, computed once.
  venue_rows AS (
    SELECT
      k.item_source AS vr_item_source, k.item_id AS vr_item_id, k.venue_id AS vr_venue_id,
      COALESCE(os.amt, 0) AS vr_opening,
      COALESCE(pa.purchase_amt, 0) AS vr_purchase_in,
      COALESCE(-pa.req_amt, 0) AS vr_req_out,
      COALESCE(pa.transfer_in_amt, 0) AS vr_transfer_in,
      COALESCE(-pa.transfer_out_amt, 0) AS vr_transfer_out,
      COALESCE(pa.other_amt, 0) AS vr_other,
      COALESCE(os.amt, 0) + COALESCE(pa.net_amt, 0) AS vr_closing,
      COALESCE(vl.live_qty, 0) AS vr_live_qty
    FROM keys k
    LEFT JOIN opening_sums os ON os.item_source = k.item_source AND os.item_id = k.item_id AND os.venue_id IS NOT DISTINCT FROM k.venue_id
    LEFT JOIN period_agg pa ON pa.item_source = k.item_source AND pa.item_id = k.item_id AND pa.venue_id IS NOT DISTINCT FROM k.venue_id
    LEFT JOIN public.v_stock_live vl ON vl.item_source = k.item_source AND vl.item_id = k.item_id AND vl.venue_id IS NOT DISTINCT FROM k.venue_id
  ),
  item_level AS (
    SELECT
      vr.vr_item_source AS il_item_source, vr.vr_item_id AS il_item_id,
      SUM(vr.vr_opening) AS il_opening,
      SUM(vr.vr_purchase_in) AS il_purchase_in,
      SUM(vr.vr_req_out) AS il_req_out,
      SUM(vr.vr_transfer_in) AS il_transfer_in,
      SUM(vr.vr_transfer_out) AS il_transfer_out,
      SUM(vr.vr_other) AS il_other,
      SUM(vr.vr_closing) AS il_closing,
      SUM(vr.vr_live_qty) AS il_live_qty
    FROM venue_rows vr
    GROUP BY vr.vr_item_source, vr.vr_item_id
  ),
  item_meta AS (
    SELECT 'inventory'::text AS im_item_source, i.id AS im_item_id, i.name AS im_name, i.unit AS im_unit,
      CASE WHEN sd.id IS NULL THEN 'Unassigned' ELSE COALESCE(sd.code || ' — ', '') || sd.name END AS im_dept,
      COALESCE(c.name, 'Uncategorized') AS im_cat,
      COALESCE(sc.name, 'Uncategorized') AS im_subcat,
      i.image_path AS im_image_path
    FROM public.inventory_items i
    LEFT JOIN public.categories c ON c.id = i.category_id
    LEFT JOIN public.sub_departments sd ON sd.id = c.sub_department_id
    LEFT JOIN public.sub_categories sc ON sc.id = i.sub_category_id
    UNION ALL
    SELECT 'catering_store'::text, cs.id, cs.name, cs.unit,
      CASE WHEN sd2.id IS NULL THEN 'Unassigned' ELSE COALESCE(sd2.code || ' — ', '') || sd2.name END,
      COALESCE(c2.name, 'Uncategorized'),
      COALESCE(sc2.name, 'Uncategorized'),
      cs.image_path
    FROM public.catering_store_items cs
    LEFT JOIN public.categories c2 ON c2.id = cs.category_id
    LEFT JOIN public.sub_departments sd2 ON sd2.id = c2.sub_department_id
    LEFT JOIN public.sub_categories sc2 ON sc2.id = cs.sub_category_id
  ),
  base AS (
    SELECT
      il.il_item_source AS b_item_source, il.il_item_id AS b_item_id,
      COALESCE(im.im_name, '(item #' || il.il_item_id || ')') AS b_name,
      im.im_image_path AS b_image_path,
      COALESCE(im.im_unit, '') AS b_unit,
      COALESCE(im.im_dept, 'Unassigned') AS b_dept,
      COALESCE(im.im_cat, 'Uncategorized') AS b_cat,
      COALESCE(im.im_subcat, 'Uncategorized') AS b_subcat,
      il.il_opening AS b_opening, il.il_purchase_in AS b_purchase_in, il.il_req_out AS b_req_out,
      il.il_transfer_in AS b_transfer_in, il.il_transfer_out AS b_transfer_out, il.il_other AS b_other,
      il.il_closing AS b_closing, il.il_live_qty AS b_live_qty
    FROM item_level il
    LEFT JOIN item_meta im ON im.im_item_source = il.il_item_source AND im.im_item_id = il.il_item_id
  ),
  filtered AS (
    SELECT b.* FROM base b
    WHERE (p_dept_names IS NULL OR array_length(p_dept_names, 1) IS NULL OR b.b_dept = ANY(p_dept_names))
      AND (p_cat_names IS NULL OR array_length(p_cat_names, 1) IS NULL OR b.b_cat = ANY(p_cat_names))
      AND (p_subcat_names IS NULL OR array_length(p_subcat_names, 1) IS NULL OR b.b_subcat = ANY(p_subcat_names))
      AND (p_search IS NULL OR p_search = '' OR b.b_name ILIKE '%' || p_search || '%')
      AND (NOT p_hide_zero OR (
        b.b_opening <> 0 OR b.b_purchase_in <> 0 OR b.b_req_out <> 0 OR b.b_transfer_in <> 0
        OR b.b_transfer_out <> 0 OR b.b_other <> 0 OR b.b_closing <> 0 OR b.b_live_qty <> 0
      ))
  ),
  -- fn_item_latest_rate's own full scan of v_item_purchase_history (see
  -- 00315) happens once here regardless of how many items are in
  -- `filtered` -- computing the rate for every filtered item (needed for
  -- an accurate grand total across the whole filtered set, not just this
  -- page) costs the same one scan as computing it for only the page would.
  item_rates AS (
    SELECT f.b_item_source AS r_item_source, f.b_item_id AS r_item_id,
      COALESCE(vph_best.rate_paise, sb_best.rate_paise,
               (CASE WHEN f.b_item_source = 'catering_store' THEN cs2.rate_paise ELSE inv2.rate_paise END)) AS r_rate_paise
    FROM filtered f
    LEFT JOIN (
      SELECT DISTINCT ON (v.item_source, v.item_id) v.item_source AS vph_item_source, v.item_id AS vph_item_id, v.rate_paise
      FROM public.v_item_purchase_history v
      WHERE v.rate_paise IS NOT NULL
      ORDER BY v.item_source, v.item_id, v.txn_date DESC NULLS LAST, v.logged_at DESC NULLS LAST, v.source_id DESC
    ) vph_best ON vph_best.vph_item_source = f.b_item_source AND vph_best.vph_item_id = f.b_item_id
    LEFT JOIN (
      SELECT DISTINCT ON (sb.item_source, sb.item_id) sb.item_source AS sb_item_source, sb.item_id AS sb_item_id, sb.rate_paise
      FROM public.stock_batches sb
      WHERE sb.rate_paise IS NOT NULL
      ORDER BY sb.item_source, sb.item_id, sb.created_at DESC
    ) sb_best ON sb_best.sb_item_source = f.b_item_source AND sb_best.sb_item_id = f.b_item_id
    LEFT JOIN public.catering_store_items cs2 ON f.b_item_source = 'catering_store' AND cs2.id = f.b_item_id
    LEFT JOIN public.inventory_items inv2 ON f.b_item_source = 'inventory' AND inv2.id = f.b_item_id
  ),
  counted AS (
    SELECT
      f.*, ir.r_rate_paise AS c_rate_paise,
      COUNT(*) OVER() AS c_total_count,
      ROUND(SUM(f.b_closing * COALESCE(ir.r_rate_paise, 0)) OVER())::bigint AS c_grand_total_paise
    FROM filtered f
    LEFT JOIN item_rates ir ON ir.r_item_source = f.b_item_source AND ir.r_item_id = f.b_item_id
  ),
  paged AS (
    SELECT * FROM counted
    ORDER BY counted.b_name
    LIMIT p_limit OFFSET p_offset
  ),
  page_venues AS (
    SELECT vr.vr_item_source AS pv_item_source, vr.vr_item_id AS pv_item_id,
      jsonb_agg(jsonb_build_object('venue_id', vr.vr_venue_id, 'closing', vr.vr_closing, 'live_qty', vr.vr_live_qty) ORDER BY vr.vr_venue_id NULLS FIRST) AS pv_venues
    FROM venue_rows vr
    WHERE EXISTS (SELECT 1 FROM paged p WHERE p.b_item_source = vr.vr_item_source AND p.b_item_id = vr.vr_item_id)
    GROUP BY vr.vr_item_source, vr.vr_item_id
  )
  SELECT
    p.b_item_source, p.b_item_id, p.b_name, p.b_image_path, p.b_unit, p.b_dept, p.b_cat, p.b_subcat,
    p.b_opening, p.b_purchase_in, p.b_req_out, p.b_transfer_in, p.b_transfer_out, p.b_other, p.b_closing, p.b_live_qty,
    p.c_rate_paise,
    COALESCE(pv.pv_venues, '[]'::jsonb),
    p.c_total_count,
    p.c_grand_total_paise
  FROM paged p
  LEFT JOIN page_venues pv ON pv.pv_item_source = p.b_item_source AND pv.pv_item_id = p.b_item_id
  ORDER BY p.b_name;
END;
$function$;

NOTIFY pgrst, 'reload schema';
