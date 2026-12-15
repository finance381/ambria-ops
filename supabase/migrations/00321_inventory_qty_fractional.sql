-- inventory_items.qty/blocked and venue_allocations.qty have been INT since
-- the very first migration (00002) -- every inventory-sourced requisition,
-- transfer and PO-receive line has had to be a whole number because of it
-- (Store Requisition's own "Qty must be a whole number for inventory items"
-- error is this column, not a UI choice). catering_store_items/
-- cs_venue_allocations have always been numeric with no such restriction.
-- This migration widens the inventory side to match: numeric everywhere a
-- quantity is stored, and every write path that rounded, truncated or
-- raised on a fractional qty for an inventory-sourced line now treats it
-- exactly like a catering-store line already was treated.
--
-- v_stock_live (00305/00314) references inventory_items.qty and
-- venue_allocations.qty directly in its defining query -- Postgres refuses
-- ALTER COLUMN ... TYPE on a column any view depends on ("cannot alter type
-- of a column used by a view or rule"), cast or not, so the view is
-- dropped here and recreated unchanged below, once the columns are numeric.
BEGIN;

DROP VIEW public.v_stock_live;

ALTER TABLE public.inventory_items
  ALTER COLUMN qty TYPE numeric USING qty::numeric,
  ALTER COLUMN blocked TYPE numeric USING blocked::numeric;

ALTER TABLE public.venue_allocations
  ALTER COLUMN qty TYPE numeric USING qty::numeric;

-- Unchanged from 00314 (the live body already casts every output column to
-- numeric, so there's nothing to edit here -- it only needed to not exist
-- while the ALTERs above ran).
CREATE OR REPLACE VIEW public.v_stock_live AS
SELECT 'inventory'::text AS item_source, va.item_id, va.venue_id, SUM(va.qty)::numeric AS live_qty
FROM public.venue_allocations va GROUP BY va.item_id, va.venue_id
UNION ALL
SELECT 'inventory'::text, i.id, NULL::integer,
       (i.qty - COALESCE(a.alloc_sum, 0))::numeric
FROM public.inventory_items i
LEFT JOIN (SELECT item_id, SUM(qty) AS alloc_sum FROM public.venue_allocations GROUP BY item_id) a ON a.item_id = i.id
WHERE (i.qty - COALESCE(a.alloc_sum, 0)) <> 0
UNION ALL
SELECT 'catering_store'::text, csa.item_id, csa.venue_id, SUM(csa.qty)
FROM public.cs_venue_allocations csa GROUP BY csa.item_id, csa.venue_id
UNION ALL
SELECT 'catering_store'::text, c.id, NULL::integer,
       (COALESCE(c.qty, 0) - COALESCE(ca.alloc_sum, 0))
FROM public.catering_store_items c
LEFT JOIN (SELECT item_id, SUM(qty) AS alloc_sum FROM public.cs_venue_allocations GROUP BY item_id) ca ON ca.item_id = c.id
WHERE (COALESCE(c.qty, 0) - COALESCE(ca.alloc_sum, 0)) <> 0;
REVOKE ALL ON public.v_stock_live FROM PUBLIC, authenticated, anon;

-- Was: total_alloc/item_qty declared INTEGER, so a fractional
-- venue_allocations.qty or inventory_items.qty silently rounded before this
-- trigger's own over-allocation check ran -- it could wrongly pass (or
-- wrongly block) a real fractional allocation. Only the declared types
-- change; the comparison logic is identical.
CREATE OR REPLACE FUNCTION public.check_allocation_sum()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  total_alloc NUMERIC;
  item_qty NUMERIC;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.qty <= OLD.qty THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(SUM(qty), 0) INTO total_alloc
  FROM venue_allocations
  WHERE item_id = NEW.item_id AND id != COALESCE(NEW.id, -1);

  total_alloc := total_alloc + NEW.qty;

  SELECT qty INTO item_qty
  FROM inventory_items WHERE id = NEW.item_id;

  IF total_alloc > item_qty THEN
    RAISE EXCEPTION 'Allocation total (%) exceeds item qty (%)', total_alloc, item_qty;
  END IF;

  RETURN NEW;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.rpc_submit_store_requisition(p_date_from date, p_date_to date, p_dept_rows jsonb, p_event_ids bigint[] DEFAULT '{}'::bigint[], p_requisition_no text DEFAULT NULL::text, p_casual_slip_paths text[] DEFAULT '{}'::text[], p_venue_id integer DEFAULT NULL::integer)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_req_id bigint;
  v_dept_row jsonb;
  v_dept_row_id bigint;
  v_item jsonb;
  v_casual jsonb;
  v_adj jsonb;
  v_line jsonb;
  v_total bigint := 0;
  v_amount bigint;
  v_sort int := 0;
  v_sri_id bigint;
  v_applied numeric;
BEGIN
  IF NOT user_can('procurement.requisitions') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF p_date_to < p_date_from THEN
    RAISE EXCEPTION 'To date cannot be before From date';
  END IF;
  IF p_venue_id IS NULL THEN
    RAISE EXCEPTION 'Venue is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_venue_id AND active) THEN
    RAISE EXCEPTION 'Venue not found or inactive';
  END IF;

  INSERT INTO public.store_requisitions (date_from, date_to, created_by, event_ids, requisition_no, casual_slip_paths, venue_id)
  VALUES (p_date_from, p_date_to, auth.uid(), COALESCE(p_event_ids, '{}'::bigint[]), NULLIF(trim(p_requisition_no), ''), COALESCE(p_casual_slip_paths, '{}'::text[]), p_venue_id)
  RETURNING id INTO v_req_id;

  FOR v_dept_row IN SELECT * FROM jsonb_array_elements(p_dept_rows) LOOP
    v_sort := v_sort + 1;
    INSERT INTO public.store_requisition_dept_rows (store_requisition_id, department_id, sub_department_id, section, remarks, req_no, req_image_paths, sort_order)
    VALUES (
      v_req_id,
      (v_dept_row->>'department_id')::bigint,
      (v_dept_row->>'sub_department_id')::bigint,
      v_dept_row->>'section',
      v_dept_row->>'remarks',
      NULLIF(trim(v_dept_row->>'req_no'), ''),
      COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(COALESCE(v_dept_row->'req_image_paths', '[]'::jsonb)) x), '{}'::text[]),
      v_sort
    )
    RETURNING id INTO v_dept_row_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'items', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_item->>'qty')::numeric * (v_item->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_items (dept_row_id, item_source, item_id, item_name, unit, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        v_item->>'item_source',
        (v_item->>'item_id')::bigint,
        v_item->>'item_name',
        v_item->>'unit',
        (v_item->>'qty')::numeric,
        (v_item->>'rate_paise')::bigint,
        v_amount
      )
      RETURNING id INTO v_sri_id;
      v_total := v_total + v_amount;

      IF v_item->>'item_source' = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
      ELSE
        UPDATE public.inventory_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
      END IF;

      v_applied := public._stock_alloc_adjust(v_item->>'item_source', (v_item->>'item_id')::bigint, p_venue_id, -(v_item->>'qty')::numeric);
      UPDATE public.store_requisition_items SET alloc_deducted_qty = -v_applied WHERE id = v_sri_id;
    END LOOP;

    FOR v_casual IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'casuals', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_casual->>'qty')::numeric * (v_casual->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_casuals (dept_row_id, casual_roster_id, casual_type, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        NULLIF(v_casual->>'casual_roster_id', '')::bigint,
        v_casual->>'casual_type',
        (v_casual->>'qty')::numeric,
        (v_casual->>'rate_paise')::bigint,
        v_amount
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_line IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'expense_lines', '[]'::jsonb)) LOOP
      v_amount := (v_line->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_lines (dept_row_id, expense_type_id, expense_sub_type_id, qty, rate_paise, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_line->>'expense_type_id')::bigint,
        NULLIF(v_line->>'expense_sub_type_id', '')::bigint,
        (v_line->>'qty')::numeric,
        (v_line->>'rate_paise')::bigint,
        v_amount,
        COALESCE(v_line->'meta', '{}'::jsonb),
        NULLIF(trim(v_line->>'remarks'), '')
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_adj IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'adjustments', '[]'::jsonb)) LOOP
      v_amount := (v_adj->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_adjustments (dept_row_id, expense_type_id, expense_sub_type_id, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_adj->>'expense_type_id')::bigint,
        NULLIF(v_adj->>'expense_sub_type_id', '')::bigint,
        v_amount,
        COALESCE(v_adj->'meta', '{}'::jsonb),
        NULLIF(trim(v_adj->>'remarks'), '')
      );
      v_total := v_total - v_amount;
    END LOOP;
  END LOOP;

  UPDATE public.store_requisitions SET total_paise = v_total WHERE id = v_req_id;
  PERFORM public._stock_mv_sync_requisition(v_req_id);

  RETURN v_req_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.rpc_update_store_requisition(p_id bigint, p_date_from date, p_date_to date, p_dept_rows jsonb, p_event_ids bigint[] DEFAULT '{}'::bigint[], p_requisition_no text DEFAULT NULL::text, p_casual_slip_paths text[] DEFAULT '{}'::text[], p_venue_id integer DEFAULT NULL::integer)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item record;
  v_dept_row jsonb;
  v_dept_row_id bigint;
  v_it jsonb;
  v_casual jsonb;
  v_adj jsonb;
  v_line jsonb;
  v_total bigint := 0;
  v_amount bigint;
  v_sort int := 0;
  v_old_venue_id integer;
  v_alloc_tracked boolean;
  v_eff_venue_id integer;
  v_sri_id bigint;
  v_applied numeric;
BEGIN
  IF NOT user_can('procurement.requisitions') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  SELECT venue_id, alloc_tracked INTO v_old_venue_id, v_alloc_tracked FROM public.store_requisitions WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Store requisition not found';
  END IF;
  v_eff_venue_id := CASE WHEN v_alloc_tracked THEN p_venue_id ELSE NULL END;
  IF p_date_to < p_date_from THEN
    RAISE EXCEPTION 'To date cannot be before From date';
  END IF;
  IF p_venue_id IS NULL THEN
    RAISE EXCEPTION 'Venue is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_venue_id AND active) THEN
    RAISE EXCEPTION 'Venue not found or inactive';
  END IF;

  FOR v_item IN
    SELECT sri.item_source, sri.item_id, sri.qty, sri.alloc_deducted_qty
    FROM public.store_requisition_items sri
    JOIN public.store_requisition_dept_rows dr ON dr.id = sri.dept_row_id
    WHERE dr.store_requisition_id = p_id
  LOOP
    IF v_item.item_source = 'catering_store' THEN
      UPDATE public.catering_store_items SET qty = qty + v_item.qty WHERE id = v_item.item_id;
    ELSE
      UPDATE public.inventory_items SET qty = qty + v_item.qty WHERE id = v_item.item_id;
    END IF;
    IF COALESCE(v_item.alloc_deducted_qty, 0) > 0 THEN
      PERFORM public._stock_alloc_adjust(v_item.item_source, v_item.item_id, v_old_venue_id, v_item.alloc_deducted_qty);
    END IF;
  END LOOP;

  DELETE FROM public.store_requisition_dept_rows WHERE store_requisition_id = p_id;

  UPDATE public.store_requisitions
  SET date_from = p_date_from, date_to = p_date_to, total_paise = 0,
      event_ids = COALESCE(p_event_ids, '{}'::bigint[]),
      requisition_no = NULLIF(trim(p_requisition_no), ''),
      casual_slip_paths = COALESCE(p_casual_slip_paths, '{}'::text[]),
      venue_id = p_venue_id
  WHERE id = p_id;

  FOR v_dept_row IN SELECT * FROM jsonb_array_elements(p_dept_rows) LOOP
    v_sort := v_sort + 1;
    INSERT INTO public.store_requisition_dept_rows (store_requisition_id, department_id, sub_department_id, section, remarks, req_no, req_image_paths, sort_order)
    VALUES (
      p_id,
      (v_dept_row->>'department_id')::bigint,
      (v_dept_row->>'sub_department_id')::bigint,
      v_dept_row->>'section',
      v_dept_row->>'remarks',
      NULLIF(trim(v_dept_row->>'req_no'), ''),
      COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(COALESCE(v_dept_row->'req_image_paths', '[]'::jsonb)) x), '{}'::text[]),
      v_sort
    )
    RETURNING id INTO v_dept_row_id;

    FOR v_it IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'items', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_it->>'qty')::numeric * (v_it->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_items (dept_row_id, item_source, item_id, item_name, unit, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        v_it->>'item_source',
        (v_it->>'item_id')::bigint,
        v_it->>'item_name',
        v_it->>'unit',
        (v_it->>'qty')::numeric,
        (v_it->>'rate_paise')::bigint,
        v_amount
      )
      RETURNING id INTO v_sri_id;
      v_total := v_total + v_amount;

      IF v_it->>'item_source' = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = qty - (v_it->>'qty')::numeric WHERE id = (v_it->>'item_id')::bigint;
      ELSE
        UPDATE public.inventory_items SET qty = qty - (v_it->>'qty')::numeric WHERE id = (v_it->>'item_id')::bigint;
      END IF;

      v_applied := public._stock_alloc_adjust(v_it->>'item_source', (v_it->>'item_id')::bigint, v_eff_venue_id, -(v_it->>'qty')::numeric);
      UPDATE public.store_requisition_items SET alloc_deducted_qty = -v_applied WHERE id = v_sri_id;
    END LOOP;

    FOR v_casual IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'casuals', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_casual->>'qty')::numeric * (v_casual->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_casuals (dept_row_id, casual_roster_id, casual_type, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        NULLIF(v_casual->>'casual_roster_id', '')::bigint,
        v_casual->>'casual_type',
        (v_casual->>'qty')::numeric,
        (v_casual->>'rate_paise')::bigint,
        v_amount
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_line IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'expense_lines', '[]'::jsonb)) LOOP
      v_amount := (v_line->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_lines (dept_row_id, expense_type_id, expense_sub_type_id, qty, rate_paise, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_line->>'expense_type_id')::bigint,
        NULLIF(v_line->>'expense_sub_type_id', '')::bigint,
        (v_line->>'qty')::numeric,
        (v_line->>'rate_paise')::bigint,
        v_amount,
        COALESCE(v_line->'meta', '{}'::jsonb),
        NULLIF(trim(v_line->>'remarks'), '')
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_adj IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'adjustments', '[]'::jsonb)) LOOP
      v_amount := (v_adj->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_adjustments (dept_row_id, expense_type_id, expense_sub_type_id, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_adj->>'expense_type_id')::bigint,
        NULLIF(v_adj->>'expense_sub_type_id', '')::bigint,
        v_amount,
        COALESCE(v_adj->'meta', '{}'::jsonb),
        NULLIF(trim(v_adj->>'remarks'), '')
      );
      v_total := v_total - v_amount;
    END LOOP;
  END LOOP;

  UPDATE public.store_requisitions SET total_paise = v_total WHERE id = p_id;
  PERFORM public._stock_mv_sync_requisition(p_id);

  RETURN p_id;
END;
$function$
;

-- Was transcribed from a live pg_get_functiondef fetch that still showed the
-- pre-00309 6-parameter signature (no p_image_paths/image_paths) -- 00309
-- (store_transfer_images, an older/lower-numbered migration file) appears
-- to not actually be live on this database yet, even though
-- StoreTransferForm.jsx already calls this RPC with p_image_paths when
-- photos are attached (so Store Transfer submissions with a photo are
-- likely already failing today, independent of this migration). Rather
-- than assume 00309 has or hasn't been applied by the time this runs, both
-- possible prior signatures are dropped and the column is (re)ensured, so
-- this migration leaves the 7-param, no-whole-number-guard version live
-- either way, regardless of application order. 00309's own copy of this
-- function has since had its whole-number guard removed too (it was never
-- live, so editing it carries no drift risk), so applying it before or
-- after this migration converges on the same, guard-free result either way.
ALTER TABLE public.store_transfers ADD COLUMN IF NOT EXISTS image_paths text[] NOT NULL DEFAULT '{}';
DROP FUNCTION IF EXISTS public.rpc_request_store_transfer(integer, integer, jsonb, date, text, text);
DROP FUNCTION IF EXISTS public.rpc_request_store_transfer(integer, integer, jsonb, date, text, text, text[]);

CREATE FUNCTION public.rpc_request_store_transfer(
  p_from_venue_id integer, p_to_venue_id integer, p_items jsonb,
  p_transfer_date date DEFAULT NULL::date, p_transfer_no text DEFAULT NULL::text, p_remarks text DEFAULT NULL::text,
  p_image_paths text[] DEFAULT NULL::text[])
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_id bigint;
  v_it jsonb;
  v_total bigint := 0;
  v_sort int := 0;
  v_source text;
  v_item_id bigint;
  v_qty numeric;
  v_name text;
  v_unit text;
  v_cat_id integer;
  v_dept bigint;
  v_catalog_rate bigint;
  v_rate bigint;
  v_src text;
  v_amount bigint;
  v_seen text[] := '{}';
  v_key text;
BEGIN
  IF NOT user_can('procurement.store_transfers') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF p_from_venue_id = p_to_venue_id THEN
    RAISE EXCEPTION 'From and To venue must be different';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_from_venue_id AND active) THEN
    RAISE EXCEPTION 'Sending venue not found or inactive';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_to_venue_id AND active) THEN
    RAISE EXCEPTION 'Receiving venue not found or inactive';
  END IF;
  IF jsonb_array_length(COALESCE(p_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Add at least one item';
  END IF;

  INSERT INTO public.store_transfers (from_venue_id, to_venue_id, transfer_date, transfer_no, remarks, image_paths, requested_by)
  VALUES (p_from_venue_id, p_to_venue_id, COALESCE(p_transfer_date, (now() AT TIME ZONE 'Asia/Kolkata')::date), NULLIF(trim(p_transfer_no), ''), NULLIF(trim(p_remarks), ''), COALESCE(p_image_paths, '{}'), auth.uid())
  RETURNING id INTO v_id;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_source := v_it->>'item_source';
    v_item_id := (v_it->>'item_id')::bigint;
    v_qty := (v_it->>'qty')::numeric;
    IF v_source NOT IN ('inventory', 'catering_store') THEN
      RAISE EXCEPTION 'Unknown item_source %', v_source;
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Quantity must be greater than zero';
    END IF;

    IF v_source = 'catering_store' THEN
      SELECT name, unit, category_id, rate_paise INTO v_name, v_unit, v_cat_id, v_catalog_rate
      FROM public.catering_store_items WHERE id = v_item_id;
    ELSE
      SELECT name, unit, category_id, rate_paise INTO v_name, v_unit, v_cat_id, v_catalog_rate
      FROM public.inventory_items WHERE id = v_item_id;
    END IF;
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'Item not found';
    END IF;

    v_key := v_source || '|' || v_item_id;
    IF v_key = ANY(v_seen) THEN
      RAISE EXCEPTION '% is listed twice', v_name;
    END IF;
    v_seen := v_seen || v_key;

    v_dept := NULL;
    IF v_cat_id IS NOT NULL THEN
      SELECT sd.department_id::bigint INTO v_dept
      FROM public.categories c
      JOIN public.sub_departments sd ON sd.id = c.sub_department_id
      WHERE c.id = v_cat_id;
    END IF;

    v_rate := NULLIF(v_it->>'rate_paise', '')::bigint;
    IF v_rate IS NOT NULL THEN
      v_src := 'manual';
    ELSE
      v_rate := public.fn_item_latest_rate(v_item_id, v_source);
      IF v_rate IS NOT NULL THEN
        v_src := 'last_purchase';
      ELSE
        v_rate := v_catalog_rate;
        v_src := 'catalog';
      END IF;
    END IF;
    IF v_rate IS NULL OR v_rate <= 0 THEN
      RAISE EXCEPTION 'No purchase rate for % -- enter a rate', v_name;
    END IF;

    v_sort := v_sort + 1;
    v_amount := ROUND(v_qty * v_rate);
    INSERT INTO public.store_transfer_items
      (store_transfer_id, item_source, item_id, item_name, unit, department_id, qty, rate_paise, rate_source, amount_paise, sort_order)
    VALUES (v_id, v_source, v_item_id, v_name, v_unit, v_dept, v_qty, v_rate, v_src, v_amount, v_sort);
    v_total := v_total + v_amount;
  END LOOP;

  UPDATE public.store_transfers SET total_paise = v_total WHERE id = v_id;

  RETURN v_id;
END;
$function$
;

-- Was: raised "must be transferred in whole numbers" on a fractional
-- inventory qty before even checking availability; also had three ::integer
-- casts drawing down/landing venue_allocations rows, which rounded a
-- fractional transfer qty on write. Both removed -- the inventory branch
-- now matches the catering_store branch below it exactly, less the
-- separate allocation tables.
CREATE OR REPLACE FUNCTION public._store_transfer_move_alloc(p_source text, p_item_id bigint, p_item_name text, p_from_venue integer, p_to_venue integer, p_qty numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_avail numeric;
  v_left numeric := p_qty;
  r record;
  v_match_id bigint;
  v_match_qty numeric;
  v_code text;
BEGIN
  IF p_source = 'inventory' THEN
    PERFORM 1 FROM public.venue_allocations WHERE item_id = p_item_id AND venue_id = p_from_venue FOR UPDATE;
    SELECT COALESCE(sum(qty), 0) INTO v_avail FROM public.venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_from_venue;
    IF v_avail < p_qty THEN
      SELECT code INTO v_code FROM public.venues WHERE id = p_from_venue;
      RAISE EXCEPTION 'Only % of % available at %', v_avail, p_item_name, COALESCE(v_code, 'sending venue');
    END IF;

    -- Drain the sender's rows, venue-level row first (venue-level only --
    -- no sub_venue_id/sub_department_id targeting on a transfer line).
    FOR r IN SELECT id, qty FROM public.venue_allocations
              WHERE item_id = p_item_id AND venue_id = p_from_venue
              ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
    LOOP
      EXIT WHEN v_left <= 0;
      IF r.qty <= v_left THEN
        DELETE FROM public.venue_allocations WHERE id = r.id;
        v_left := v_left - r.qty;
      ELSE
        UPDATE public.venue_allocations SET qty = r.qty - v_left WHERE id = r.id;
        v_left := 0;
      END IF;
    END LOOP;

    -- Land on the receiver's venue-level row (same match/insert shape as
    -- fn_merge_inventory_item, 00181).
    SELECT id, qty INTO v_match_id, v_match_qty FROM public.venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_to_venue
       AND sub_venue_id IS NULL AND sub_department_id IS NULL
     ORDER BY id LIMIT 1 FOR UPDATE;
    IF v_match_id IS NOT NULL THEN
      UPDATE public.venue_allocations SET qty = v_match_qty + p_qty WHERE id = v_match_id;
    ELSE
      INSERT INTO public.venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
      VALUES (p_item_id, p_to_venue, NULL, NULL, p_qty);
    END IF;

  ELSIF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.cs_venue_allocations WHERE item_id = p_item_id AND venue_id = p_from_venue FOR UPDATE;
    SELECT COALESCE(sum(qty), 0) INTO v_avail FROM public.cs_venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_from_venue;
    IF v_avail < p_qty THEN
      SELECT code INTO v_code FROM public.venues WHERE id = p_from_venue;
      RAISE EXCEPTION 'Only % of % available at %', v_avail, p_item_name, COALESCE(v_code, 'sending venue');
    END IF;

    FOR r IN SELECT id, qty FROM public.cs_venue_allocations
              WHERE item_id = p_item_id AND venue_id = p_from_venue
              ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
    LOOP
      EXIT WHEN v_left <= 0;
      IF r.qty <= v_left THEN
        DELETE FROM public.cs_venue_allocations WHERE id = r.id;
        v_left := v_left - r.qty;
      ELSE
        UPDATE public.cs_venue_allocations SET qty = r.qty - v_left WHERE id = r.id;
        v_left := 0;
      END IF;
    END LOOP;

    SELECT id, qty INTO v_match_id, v_match_qty FROM public.cs_venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_to_venue
       AND sub_venue_id IS NULL AND sub_department_id IS NULL
     ORDER BY id LIMIT 1 FOR UPDATE;
    IF v_match_id IS NOT NULL THEN
      UPDATE public.cs_venue_allocations SET qty = v_match_qty + p_qty WHERE id = v_match_id;
    ELSE
      INSERT INTO public.cs_venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
      VALUES (p_item_id, p_to_venue, NULL, NULL, p_qty);
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown item_source %', p_source;
  END IF;
END;
$function$
;

-- Was: the positive-delta branch rounded to an integer first (and skipped
-- entirely under 0.5), because venue_allocations.qty couldn't hold a
-- fraction. Now numeric, so the inventory branch matches the
-- catering_store branch below it: the delta is applied as-is, no rounding.
CREATE OR REPLACE FUNCTION public._stock_alloc_adjust(p_source text, p_item_id bigint, p_venue_id integer, p_delta numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_match_id bigint;
  v_match_qty numeric;
  v_left numeric;
  v_applied numeric := 0;
  r record;
BEGIN
  IF p_venue_id IS NULL OR p_delta = 0 THEN
    RETURN 0;
  END IF;

  IF p_source = 'inventory' THEN
    IF p_delta > 0 THEN
      -- A sub-block, not the function body itself: it opens an implicit
      -- savepoint, so if some other trigger on this table (e.g. an
      -- allocation-can't-exceed-qty guard) rejects the write, only this
      -- attempt rolls back. The receive/requisition call that got us here
      -- never blocks on an allocation-side problem; it just shows up as
      -- Unreconciled, same as every other case this function already
      -- declines rather than raises.
      BEGIN
        SELECT id, qty INTO v_match_id, v_match_qty FROM public.venue_allocations
         WHERE item_id = p_item_id AND venue_id = p_venue_id
           AND sub_venue_id IS NULL AND sub_department_id IS NULL
         ORDER BY id LIMIT 1 FOR UPDATE;
        IF v_match_id IS NOT NULL THEN
          UPDATE public.venue_allocations SET qty = v_match_qty + p_delta WHERE id = v_match_id;
        ELSE
          INSERT INTO public.venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
          VALUES (p_item_id, p_venue_id, NULL, NULL, p_delta);
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING '_stock_alloc_adjust: inventory add of % at item % venue % rejected: %', p_delta, p_item_id, p_venue_id, SQLERRM;
        RETURN 0;
      END;
      RETURN p_delta;
    ELSE
      v_left := -p_delta;
      PERFORM 1 FROM public.venue_allocations WHERE item_id = p_item_id AND venue_id = p_venue_id FOR UPDATE;
      FOR r IN SELECT id, qty FROM public.venue_allocations
                WHERE item_id = p_item_id AND venue_id = p_venue_id
                ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
      LOOP
        EXIT WHEN v_left <= 0;
        IF r.qty <= v_left THEN
          DELETE FROM public.venue_allocations WHERE id = r.id;
          v_left := v_left - r.qty; v_applied := v_applied + r.qty;
        ELSE
          UPDATE public.venue_allocations SET qty = r.qty - v_left WHERE id = r.id;
          v_applied := v_applied + v_left; v_left := 0;
        END IF;
      END LOOP;
      RETURN -v_applied;
    END IF;

  ELSIF p_source = 'catering_store' THEN
    IF p_delta > 0 THEN
      BEGIN
        SELECT id, qty INTO v_match_id, v_match_qty FROM public.cs_venue_allocations
         WHERE item_id = p_item_id AND venue_id = p_venue_id
           AND sub_venue_id IS NULL AND sub_department_id IS NULL
         ORDER BY id LIMIT 1 FOR UPDATE;
        IF v_match_id IS NOT NULL THEN
          UPDATE public.cs_venue_allocations SET qty = COALESCE(v_match_qty, 0) + p_delta WHERE id = v_match_id;
        ELSE
          INSERT INTO public.cs_venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
          VALUES (p_item_id, p_venue_id, NULL, NULL, p_delta);
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING '_stock_alloc_adjust: catering_store add of % at item % venue % rejected: %', p_delta, p_item_id, p_venue_id, SQLERRM;
        RETURN 0;
      END;
      RETURN p_delta;
    ELSE
      v_left := -p_delta;
      PERFORM 1 FROM public.cs_venue_allocations WHERE item_id = p_item_id AND venue_id = p_venue_id FOR UPDATE;
      FOR r IN SELECT id, qty FROM public.cs_venue_allocations
                WHERE item_id = p_item_id AND venue_id = p_venue_id
                ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
      LOOP
        EXIT WHEN v_left <= 0;
        IF r.qty <= v_left THEN
          DELETE FROM public.cs_venue_allocations WHERE id = r.id;
          v_left := v_left - r.qty; v_applied := v_applied + r.qty;
        ELSE
          UPDATE public.cs_venue_allocations SET qty = r.qty - v_left WHERE id = r.id;
          v_applied := v_applied + v_left; v_left := 0;
        END IF;
      END LOOP;
      RETURN -v_applied;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown item_source %', p_source;
  END IF;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.fn_edit_expense(p_expense_id bigint, p_expense jsonb, p_allocations jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_row public.expenses%ROWTYPE;
  v_old_status text;
  v_new_amount_paise bigint;
  v_new_cash_paise bigint;
  v_new_credit_paise bigint;
  v_new_wallet_spend bigint;
  v_old_wallet_spend bigint;
  v_wallet_diff bigint;
  v_expense_type_id bigint;
  v_entry_dept_id bigint;
  v_entry_dept_name text;
  v_et_dept_id bigint;
  v_et_sub_dept_id bigint;
  v_alloc jsonb;
  v_alloc_sum bigint := 0;
  v_final_allocations jsonb;
  v_new_meta jsonb;
  v_old_items jsonb;
  v_new_items jsonb;
  v_has_resolved boolean;
  v_mi integer;
  v_old_line jsonb;
  v_new_line jsonb;
  v_merged jsonb;
  v_new_qty numeric;
  v_old_qty numeric;
  v_old_rate bigint;
  v_new_rate bigint;
  v_src text;
  v_iid bigint;
  v_old_recv numeric;
  v_changed boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;

  SELECT * INTO v_row FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;
  IF v_row.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'This expense was deleted';
  END IF;
  IF v_row.user_id <> auth.uid() THEN
    RAISE EXCEPTION 'Not your expense';
  END IF;
  IF v_row.status NOT IN ('recorded', 'flagged') THEN
    RAISE EXCEPTION 'This expense can no longer be edited (status: %)', v_row.status;
  END IF;

  v_old_status := v_row.status;
  v_new_amount_paise := COALESCE((p_expense->>'amount_paise')::bigint, 0);
  v_new_cash_paise := COALESCE((p_expense->>'payment_cash_paise')::bigint, 0);
  v_new_credit_paise := COALESCE((p_expense->>'payment_credit_paise')::bigint, 0);
  v_expense_type_id := NULLIF(p_expense->>'expense_type_id', '')::bigint;

  IF v_expense_type_id IS NOT NULL THEN
    SELECT department_id, sub_department_id INTO v_et_dept_id, v_et_sub_dept_id
    FROM public.expense_types WHERE id = v_expense_type_id;

    v_entry_dept_id := v_et_dept_id;
    IF v_entry_dept_id IS NULL AND v_et_sub_dept_id IS NOT NULL THEN
      SELECT department_id INTO v_entry_dept_id FROM public.sub_departments WHERE id = v_et_sub_dept_id;
    END IF;

    IF v_entry_dept_id IS NOT NULL THEN
      SELECT name INTO v_entry_dept_name FROM public.departments WHERE id = v_entry_dept_id;
      IF v_entry_dept_name IS NULL THEN
        RAISE EXCEPTION 'Expense type''s department #% could not be found -- it may be inactive or hidden. Ask an admin to check Categories > Departments before saving this edit.', v_entry_dept_id
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  v_new_meta := p_expense->'metadata';
  v_old_items := v_row.metadata->'item_receipts';
  IF jsonb_typeof(v_old_items) = 'array' THEN
    SELECT bool_or((el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL)
      INTO v_has_resolved FROM jsonb_array_elements(v_old_items) AS el;

    IF v_has_resolved THEN
      v_new_items := v_new_meta->'item_receipts';
      IF jsonb_typeof(v_new_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_new_items) != jsonb_array_length(v_old_items) THEN
        RAISE EXCEPTION 'Items on this expense are already in stock -- lines can''t be added or removed. Contact the store receiver.'
          USING ERRCODE = 'P0001';
      END IF;

      FOR v_mi IN 0 .. jsonb_array_length(v_old_items) - 1 LOOP
        v_old_line := v_old_items->v_mi;
        v_new_line := v_new_items->v_mi;

        IF (v_old_line->>'cancel_reason') IS NOT NULL THEN
          v_new_items := jsonb_set(v_new_items, ARRAY[v_mi::text], v_old_line);
          CONTINUE;
        END IF;
        IF (v_old_line->>'resulting_item_id') IS NULL THEN
          CONTINUE;
        END IF;

        IF NULLIF(v_new_line->>'resulting_item_id', '') IS DISTINCT FROM NULLIF(v_old_line->>'resulting_item_id', '') THEN
          RAISE EXCEPTION 'Items on this expense changed after this form was opened -- reload and try again.'
            USING ERRCODE = 'P0001';
        END IF;

        v_merged := v_old_line;
        v_changed := false;
        v_new_qty := NULLIF(v_new_line->>'qty', '')::numeric;
        v_old_qty := NULLIF(v_old_line->>'qty', '')::numeric;
        v_old_rate := NULLIF(v_old_line->>'rate_paise', '')::bigint;
        v_new_rate := COALESCE(NULLIF(v_new_line->>'rate_paise', '')::bigint, v_old_rate);

        IF v_new_qty IS DISTINCT FROM v_old_qty THEN
          IF v_new_qty IS NULL OR v_new_qty <= 0 THEN
            RAISE EXCEPTION 'Qty for a received item must be greater than 0 -- to remove it, contact the store receiver.'
              USING ERRCODE = 'P0001';
          END IF;

          v_src := v_old_line->>'matched_source';
          v_iid := NULLIF(v_old_line->>'resulting_item_id', '')::bigint;
          IF v_src IN ('inventory', 'catering_store') AND v_iid IS NOT NULL THEN
            SELECT qty INTO v_old_recv FROM public.stock_movements
             WHERE expense_id = p_expense_id AND expense_line_idx = v_mi
               AND movement_type = 'purchase' AND NOT is_reversal;
            IF v_old_recv IS NULL THEN
              v_old_recv := COALESCE(NULLIF(v_old_line->>'qty_received', '')::numeric, v_old_qty);
            END IF;

            IF v_old_recv = v_old_qty THEN
              -- The billed qty and the physically received qty matched, so
              -- this is a genuine physical correction -- restock it.
              PERFORM public._expense_item_line_restock(p_expense_id, v_mi, v_src, v_iid, v_old_recv, v_new_qty);
              v_merged := v_merged || jsonb_build_object(
                'qty_received', v_new_qty,
                'original_qty_received', COALESCE(v_old_line->'original_qty_received', to_jsonb(v_old_recv))
              );
            END IF;
          END IF;
          v_merged := v_merged || jsonb_build_object('qty', v_new_qty);
          v_changed := true;
        END IF;

        IF v_new_rate IS DISTINCT FROM v_old_rate THEN
          v_merged := v_merged || jsonb_build_object(
            'rate_paise', v_new_rate,
            'original_rate_paise', COALESCE(v_old_line->'original_rate_paise', v_old_line->'rate_paise')
          );
          v_changed := true;
        END IF;

        IF v_changed THEN
          v_merged := v_merged || jsonb_build_object(
            'line_total_paise', ROUND(COALESCE(v_new_qty, v_old_qty) * COALESCE(v_new_rate, 0)),
            'edited_at', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'edited_by', auth.uid()::text
          );
        END IF;

        v_new_items := jsonb_set(v_new_items, ARRAY[v_mi::text], v_merged);
      END LOOP;

      v_new_meta := jsonb_set(v_new_meta, ARRAY['item_receipts'], v_new_items);
    END IF;
  END IF;

  UPDATE public.expenses SET
    expense_type_id = v_expense_type_id,
    expense_sub_type_id = NULLIF(p_expense->>'expense_sub_type_id', '')::bigint,
    amount_paise = v_new_amount_paise,
    tax_paise = COALESCE((p_expense->>'tax_paise')::bigint, 0),
    payment_cash_paise = v_new_cash_paise,
    payment_credit_paise = v_new_credit_paise,
    payment_credit_cash_paise = COALESCE((p_expense->>'payment_credit_cash_paise')::bigint, 0),
    payment_credit_bank_paise = COALESCE((p_expense->>'payment_credit_bank_paise')::bigint, 0),
    payment_credit_mode = p_expense->>'payment_credit_mode',
    cash_due_date = NULLIF(p_expense->>'cash_due_date', '')::date,
    bank_due_date = NULLIF(p_expense->>'bank_due_date', '')::date,
    description = p_expense->>'description',
    expense_date = NULLIF(p_expense->>'expense_date', '')::date,
    event_id = NULLIF(p_expense->>'event_id', '')::bigint,
    extra_event_ids = CASE WHEN p_expense->'extra_event_ids' IS NOT NULL AND jsonb_typeof(p_expense->'extra_event_ids') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_expense->'extra_event_ids'))::bigint[]
      ELSE NULL END,
    metadata = v_new_meta,
    vendor_name = p_expense->>'vendor_name',
    travel_from = p_expense->>'travel_from',
    travel_to = p_expense->>'travel_to',
    travel_mode = p_expense->>'travel_mode',
    receipt_paths = CASE WHEN p_expense->'receipt_paths' IS NOT NULL AND jsonb_typeof(p_expense->'receipt_paths') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_expense->'receipt_paths'))
      ELSE NULL END
  WHERE id = p_expense_id;

  FOR v_alloc IN SELECT * FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb))
  LOOP
    v_alloc_sum := v_alloc_sum + COALESCE((v_alloc->>'amount_paise')::bigint, 0);
  END LOOP;

  v_final_allocations := COALESCE(p_allocations, '[]'::jsonb);
  IF v_new_amount_paise - v_alloc_sum > 0 THEN
    IF v_entry_dept_id IS NULL THEN
      RAISE EXCEPTION 'This expense type has no department configured and % is unallocated -- ask an admin to set one, or allocate the full amount yourself before saving.', to_char((v_new_amount_paise - v_alloc_sum) / 100.0, 'FM999999999.00')
        USING ERRCODE = 'P0001';
    END IF;
    v_final_allocations := v_final_allocations || jsonb_build_array(jsonb_build_object(
      'department', v_entry_dept_name,
      'department_id', v_entry_dept_id,
      'venue_id', NULL,
      'expense_type_id', v_expense_type_id,
      'expense_sub_type_id', NULLIF(p_expense->>'expense_sub_type_id', '')::bigint,
      'amount_paise', v_new_amount_paise - v_alloc_sum,
      'remarks', NULL,
      'source', 'auto_default'
    ));
  END IF;

  PERFORM public.fn_replace_expense_allocations(p_expense_id, v_final_allocations);

  v_new_wallet_spend := CASE WHEN v_new_credit_paise > 0 THEN v_new_cash_paise ELSE v_new_amount_paise END;
  v_old_wallet_spend := COALESCE(public.fn_expense_wallet_debited_net(p_expense_id), 0);
  v_wallet_diff := v_new_wallet_spend - v_old_wallet_spend;

  IF v_old_status = 'flagged' THEN
    v_wallet_diff := 0;
  END IF;

  IF v_wallet_diff > 0 THEN
    PERFORM public.wallet_self_debit(
      v_wallet_diff,
      'Expense edited: +' || to_char(v_wallet_diff / 100.0, 'FM999999999.00') || ' pts',
      'expense', p_expense_id::text
    );
  ELSIF v_wallet_diff < 0 THEN
    PERFORM public.wallet_self_credit(
      -v_wallet_diff,
      'Expense edited: -' || to_char((-v_wallet_diff) / 100.0, 'FM999999999.00') || ' pts',
      'expense_refund', p_expense_id::text
    );
  END IF;
END;
$function$
;

-- Was: v_new_qty declared int, so RETURNING qty INTO v_new_qty silently
-- rounded the post-breakage qty it reports back once qty could hold a
-- fraction.
CREATE OR REPLACE FUNCTION public.log_breakage(p_item_id bigint, p_event_id bigint, p_qty integer, p_reason text, p_logged_by uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_new_qty numeric;
  v_affected jsonb;
BEGIN
  UPDATE inventory_items
  SET qty = GREATEST(0, qty - p_qty)
  WHERE id = p_item_id
  RETURNING qty INTO v_new_qty;

  INSERT INTO breakage_logs (item_id, event_id, qty, reason, logged_by)
  VALUES (p_item_id, p_event_id, p_qty, p_reason, p_logged_by);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'event_id', e.id,
    'event_name', e.event_name,
    'contract_date', e.contract_date,
    'venue_name', e.venue_name,
    'blocked_qty', ei.qty,
    'available', v_new_qty - COALESCE((
      SELECT SUM(ei2.qty) FROM event_items ei2
      WHERE ei2.item_id = p_item_id
        AND ei2.block_status = 'confirmed'
        AND ei2.id != ei.id
        AND ei2.block_from <= ei.block_to
        AND ei2.block_to >= ei.block_from
    ), 0)
  )), '[]'::jsonb)
  INTO v_affected
  FROM event_items ei
  JOIN events e ON e.id = ei.event_id
  WHERE ei.item_id = p_item_id
    AND ei.block_status = 'confirmed'
    AND e.contract_date >= CURRENT_DATE
    AND ei.event_id IS DISTINCT FROM p_event_id;

  RETURN jsonb_build_object(
    'new_qty', v_new_qty,
    'affected_events', v_affected
  );
END;
$function$
;

-- Signature changes below (parameter/return type) -- CREATE OR REPLACE
-- can't alter those, so each is dropped first. None has an explicit
-- REVOKE on record (confirmed live: proacl shows the default PUBLIC grant
-- on all three), so no GRANT/REVOKE needs reapplying after recreation.

DROP FUNCTION public.fn_merge_inventory_item(integer, integer, jsonb, integer);

-- Was: p_add_qty/v_qty/v_match_qty integer, v_alloc_qty integer with an
-- explicit ROUND() -- a fractional merge-in quantity got rounded before
-- ever reaching the (already numeric) catalog/allocation rows.
CREATE OR REPLACE FUNCTION public.fn_merge_inventory_item(p_target_id integer, p_add_qty numeric, p_allocs jsonb, p_source_id integer DEFAULT NULL::integer)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_qty numeric;
  v_cat bigint;
  v_subcat bigint;
  v_submitted uuid;
  v_row jsonb;
  v_venue_id integer;
  v_sub_venue_id integer;
  v_sub_dept_id integer;
  v_alloc_qty numeric;
  v_match_id integer;
  v_match_qty numeric;
  v_src_cat bigint;
BEGIN
  IF p_target_id IS NULL THEN RAISE EXCEPTION 'target item required'; END IF;

  SELECT qty, category_id, sub_category_id, submitted_by
    INTO v_qty, v_cat, v_subcat, v_submitted
    FROM public.inventory_items WHERE id = p_target_id FOR UPDATE;
  IF v_qty IS NULL THEN RAISE EXCEPTION 'Target item #% not found', p_target_id; END IF;

  -- Mirrors the inventory_update RLS policy's USING clause.
  IF NOT (
    user_role() = ANY (ARRAY['admin','auditor'])
    OR v_submitted = auth.uid()
    OR (user_can('review.dept.approve') AND EXISTS (
          SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND v_cat = ANY (p.category_ids)))
    OR (user_can('inventory.items') AND public.fn_inventory_item_scope_visible(v_cat, v_subcat, v_submitted))
  ) THEN
    RAISE EXCEPTION 'Not permitted to update inventory item #%', p_target_id USING ERRCODE = '42501';
  END IF;

  v_qty := v_qty + COALESCE(p_add_qty, 0);
  UPDATE public.inventory_items SET qty = v_qty WHERE id = p_target_id;

  FOR v_row IN SELECT * FROM jsonb_array_elements(COALESCE(p_allocs, '[]'::jsonb))
  LOOP
    v_venue_id := NULLIF(v_row->>'venue_id', '')::integer;
    v_sub_venue_id := NULLIF(v_row->>'sub_venue_id', '')::integer;
    v_sub_dept_id := NULLIF(v_row->>'sub_department_id', '')::integer;
    v_alloc_qty := COALESCE((v_row->>'qty')::numeric, 0);
    IF v_venue_id IS NULL OR v_alloc_qty <= 0 THEN CONTINUE; END IF;

    SELECT id, qty INTO v_match_id, v_match_qty
      FROM public.venue_allocations
     WHERE item_id = p_target_id AND venue_id = v_venue_id
       AND sub_venue_id IS NOT DISTINCT FROM v_sub_venue_id
       AND sub_department_id IS NOT DISTINCT FROM v_sub_dept_id;

    IF v_match_id IS NOT NULL THEN
      UPDATE public.venue_allocations SET qty = v_match_qty + v_alloc_qty WHERE id = v_match_id;
    ELSE
      INSERT INTO public.venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
      VALUES (p_target_id, v_venue_id, v_sub_venue_id, v_sub_dept_id, v_alloc_qty);
    END IF;
  END LOOP;

  IF p_source_id IS NOT NULL THEN
    SELECT category_id INTO v_src_cat FROM public.inventory_items WHERE id = p_source_id FOR UPDATE;
    IF FOUND THEN
      -- Mirrors the inventory_delete RLS policy's USING clause (no
      -- submitted_by branch there -- deleting your own item still needs
      -- admin/auditor or dept-approve, unlike updating it).
      IF NOT (
        user_role() = ANY (ARRAY['admin','auditor'])
        OR (user_can('review.dept.approve') AND EXISTS (
              SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND v_src_cat = ANY (p.category_ids)))
      ) THEN
        RAISE EXCEPTION 'Not permitted to delete source item #%', p_source_id USING ERRCODE = '42501';
      END IF;
      DELETE FROM public.venue_allocations WHERE item_id = p_source_id;
      DELETE FROM public.inventory_items WHERE id = p_source_id;
    END IF;
  END IF;

  RETURN v_qty;
END;
$function$
;

DROP FUNCTION public.available_qty(integer, date, date, integer);

-- Was: RETURNS integer, rounding a fractional live qty on the one event-
-- booking-availability screen that reads inventory_items.qty directly.
CREATE OR REPLACE FUNCTION public.available_qty(p_item_id integer, p_from date, p_to date, p_exclude_event_id integer DEFAULT NULL::integer)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
AS $function$
  SELECT COALESCE(i.qty, 0) - COALESCE(
    (SELECT SUM(ei.qty)
     FROM event_items ei
     WHERE ei.item_id = p_item_id
       AND ei.block_status = 'confirmed'
       AND ei.block_from <= p_to
       AND ei.block_to >= p_from
       AND (p_exclude_event_id IS NULL OR ei.event_id != p_exclude_event_id)
    ), 0)
  FROM inventory_items i
  WHERE i.id = p_item_id;
$function$
;

DROP FUNCTION public.available_qty_batch(date, date, bigint);

-- Was: the "available" output column was cast to ::int, rounding the same
-- way. tentative_held is left as-is -- it sums event_items.qty, a separate
-- table this migration doesn't touch.
CREATE OR REPLACE FUNCTION public.available_qty_batch(p_from date, p_to date, p_exclude_event_id bigint DEFAULT NULL::bigint)
 RETURNS TABLE(item_id bigint, available numeric, tentative_held integer)
 LANGUAGE plpgsql
 STABLE
AS $function$
BEGIN
  RETURN QUERY
  SELECT
    i.id AS item_id,
    GREATEST(0, i.qty
      -- 1. Confirmed blocks (other events, overlapping date range)
      - COALESCE((
          SELECT SUM(ei.qty) FROM event_items ei
          WHERE ei.item_id = i.id
            AND ei.block_status = 'confirmed'
            AND ei.block_from <= p_to AND ei.block_to >= p_from
            AND (p_exclude_event_id IS NULL OR ei.event_id != p_exclude_event_id)
        ), 0)
      -- 2. Maintenance holds (overlapping)
      - COALESCE((
          SELECT SUM(mh.qty) FROM maintenance_holds mh
          WHERE mh.item_id = i.id
            AND mh.hold_from <= p_to AND mh.hold_to >= p_from
        ), 0)
      -- 3. Dispatched out (physically gone, excluding current event's challans)
      - COALESCE((
          SELECT SUM(ci.qty_sent) FROM challan_items ci
          JOIN challans c ON c.id = ci.challan_id
          WHERE ci.inventory_item_id = i.id
            AND c.status IN ('dispatched', 'received')
            AND (p_exclude_event_id IS NULL
                 OR c.event_id IS NULL
                 OR c.event_id != p_exclude_event_id)
        ), 0)
      -- 4. Add back overlap: dispatched for OTHER events whose blocks
      --    already deducted in #1 (prevent double-counting)
      + COALESCE((
          SELECT SUM(ci.qty_sent) FROM challan_items ci
          JOIN challans c ON c.id = ci.challan_id
          WHERE ci.inventory_item_id = i.id
            AND c.type = 'event_dispatch'
            AND c.status IN ('dispatched', 'received')
            AND c.event_id IS NOT NULL
            AND (p_exclude_event_id IS NULL OR c.event_id != p_exclude_event_id)
            AND EXISTS (
              SELECT 1 FROM event_items ei
              WHERE ei.event_id = c.event_id
                AND ei.item_id = i.id
                AND ei.block_status = 'confirmed'
                AND ei.block_from <= p_to AND ei.block_to >= p_from
            )
        ), 0)
    ) AS available,
    -- Tentative (unchanged)
    COALESCE((
      SELECT SUM(ei.qty) FROM event_items ei
      WHERE ei.item_id = i.id
        AND ei.block_status = 'tentative'
        AND ei.block_from <= p_to AND ei.block_to >= p_from
        AND (p_exclude_event_id IS NULL OR ei.event_id != p_exclude_event_id)
    ), 0)::int AS tentative_held
  FROM inventory_items i
  WHERE i.status = 'approved';
END;
$function$
;

COMMIT;

NOTIFY pgrst, 'reload schema';
