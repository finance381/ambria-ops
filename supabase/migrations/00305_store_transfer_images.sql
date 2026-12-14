-- Store Transfer: photos of the physical slip (optional, any number),
-- uploaded to the 'receipts' bucket by the form before the request RPC is
-- called; the RPC only stores their paths.
ALTER TABLE public.store_transfers ADD COLUMN IF NOT EXISTS image_paths text[] NOT NULL DEFAULT '{}';

-- New trailing parameter changes the signature, so drop the old one first
-- (otherwise both overloads exist and PostgREST can't pick between them).
DROP FUNCTION IF EXISTS public.rpc_request_store_transfer(integer, integer, jsonb, date, text, text);

CREATE OR REPLACE FUNCTION public.rpc_request_store_transfer(
  p_from_venue_id integer, p_to_venue_id integer, p_items jsonb,
  p_transfer_date date DEFAULT NULL, p_transfer_no text DEFAULT NULL, p_remarks text DEFAULT NULL,
  p_image_paths text[] DEFAULT NULL)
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

    IF v_source = 'inventory' AND v_qty <> trunc(v_qty) THEN
      RAISE EXCEPTION '% must be transferred in whole numbers', v_name;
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
$function$;
