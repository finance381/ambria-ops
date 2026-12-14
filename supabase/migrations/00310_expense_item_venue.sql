-- Per-item venue on expense item receipts. Auto-receive (fn_auto_receive_expense)
-- and the manual receive RPC (receive_expense_item) previously resolved a
-- single venue for the whole expense from expense_allocations -- NULL
-- (Unassigned) whenever the expense split more than one venue, or had no
-- venue on its allocations at all. With auto-receive on, that left no way to
-- say which venue an item purchase actually stocked.
--
-- ExpenseForm.jsx's Items tab now carries an optional venue_id per item
-- (item_receipts[].venue_id). Both functions are patched, byte-for-byte
-- copies of the 00305 bodies otherwise, to prefer that per-item value and
-- fall back to the existing allocation-derived venue when it's absent --
-- every pre-existing item_receipts row has no venue_id key, so old expenses
-- behave exactly as before.

CREATE OR REPLACE FUNCTION public.fn_auto_receive_expense(p_expense_id bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_meta      jsonb;
  v_has_array boolean;
  v_items     jsonb;
  v_item      jsonb;
  v_idx       integer;
  v_item_id   bigint;
  v_source    text;
  v_qty       numeric;
  v_patch     jsonb;
  v_all_done  boolean;
  v_received  integer := 0;
  v_venue     integer;
  v_item_venue integer;
  v_unit      text;
  v_date      date;
BEGIN
  SELECT metadata INTO v_meta
    FROM public.expenses
    WHERE id = p_expense_id AND item_receipt_status = 'pending'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT (CASE WHEN bool_and(venue_id IS NOT NULL) AND count(DISTINCT venue_id) = 1 THEN min(venue_id) ELSE NULL END)
    INTO v_venue FROM public.expense_allocations WHERE expense_id = p_expense_id;
  v_date := (now() AT TIME ZONE 'Asia/Kolkata')::date;

  v_has_array := jsonb_typeof(v_meta->'item_receipts') = 'array';

  IF v_has_array THEN
    v_items := v_meta->'item_receipts';
    FOR v_idx IN 0 .. jsonb_array_length(v_items) - 1 LOOP
      v_item := v_items->v_idx;

      IF (v_item->>'resulting_item_id') IS NOT NULL OR (v_item->>'cancel_reason') IS NOT NULL THEN
        CONTINUE; -- already resolved
      END IF;

      v_source := v_item->>'matched_source';
      IF v_source IS NULL OR v_source NOT IN ('inventory', 'catering_store') THEN
        CONTINUE; -- no match yet -- needs a human to create a new item
      END IF;

      v_item_id := NULL;
      BEGIN
        v_item_id := (v_item->>'matched_item_id')::bigint;
      EXCEPTION WHEN OTHERS THEN
        v_item_id := NULL;
      END;
      IF v_item_id IS NULL THEN CONTINUE; END IF;

      v_qty := NULL;
      BEGIN
        v_qty := COALESCE((v_item->>'qty_received')::numeric, (v_item->>'qty')::numeric);
      EXCEPTION WHEN OTHERS THEN
        v_qty := NULL;
      END;
      IF v_qty IS NULL OR v_qty <= 0 THEN CONTINUE; END IF;

      v_item_venue := NULL;
      BEGIN
        v_item_venue := (v_item->>'venue_id')::integer;
      EXCEPTION WHEN OTHERS THEN
        v_item_venue := NULL;
      END;
      IF v_item_venue IS NULL THEN v_item_venue := v_venue; END IF;

      v_unit := v_item->>'unit';
      IF v_source = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
      ELSE
        UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
      END IF;
      IF NOT FOUND THEN CONTINUE; END IF; -- matched item no longer exists -- leave line pending

      PERFORM public._stock_mv_purchase(v_source, v_item_id, v_item_venue, v_qty, v_date, v_unit,
        p_expense_id => p_expense_id, p_expense_line_idx => v_idx);

      v_patch := jsonb_build_object(
        'resulting_item_id', v_item_id::text,
        'matched_source',    v_source,
        'qty_received',      v_qty,
        'auto_received',     true,
        'received_by',       NULL,
        'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
      v_items := jsonb_set(v_items, ARRAY[v_idx::text], v_item || v_patch);
      v_received := v_received + 1;
    END LOOP;

    IF v_received > 0 THEN
      v_meta := jsonb_set(v_meta, ARRAY['item_receipts'], v_items);
      SELECT bool_and(
        (el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL
      ) INTO v_all_done
      FROM jsonb_array_elements(v_items) AS el;

      UPDATE public.expenses SET
        metadata            = v_meta,
        item_receipt_status = CASE WHEN v_all_done THEN 'received' ELSE 'pending' END
      WHERE id = p_expense_id;
    END IF;

  ELSE
    -- legacy singular shape
    v_item := v_meta->'item_receipt';
    IF v_item IS NOT NULL
       AND (v_item->>'resulting_item_id') IS NULL
       AND (v_item->>'cancel_reason') IS NULL THEN
      v_source := v_item->>'matched_source';
      IF v_source IN ('inventory', 'catering_store') THEN
        v_item_id := NULL;
        BEGIN
          v_item_id := (v_item->>'matched_item_id')::bigint;
        EXCEPTION WHEN OTHERS THEN
          v_item_id := NULL;
        END;
        IF v_item_id IS NOT NULL THEN
          v_qty := NULL;
          BEGIN
            v_qty := COALESCE((v_item->>'qty_received')::numeric, (v_item->>'qty')::numeric);
          EXCEPTION WHEN OTHERS THEN
            v_qty := NULL;
          END;
          IF v_qty IS NOT NULL AND v_qty > 0 THEN
            v_item_venue := NULL;
            BEGIN
              v_item_venue := (v_item->>'venue_id')::integer;
            EXCEPTION WHEN OTHERS THEN
              v_item_venue := NULL;
            END;
            IF v_item_venue IS NULL THEN v_item_venue := v_venue; END IF;

            v_unit := v_item->>'unit';
            IF v_source = 'catering_store' THEN
              UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
            ELSE
              UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
            END IF;
            IF FOUND THEN
              PERFORM public._stock_mv_purchase(v_source, v_item_id, v_item_venue, v_qty, v_date, v_unit,
                p_expense_id => p_expense_id, p_expense_line_idx => 0);
              v_patch := jsonb_build_object(
                'resulting_item_id', v_item_id::text,
                'matched_source',    v_source,
                'qty_received',      v_qty,
                'auto_received',     true,
                'received_by',       NULL,
                'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              );
              UPDATE public.expenses SET
                metadata            = jsonb_set(v_meta, ARRAY['item_receipt'], v_item || v_patch),
                item_receipt_status = 'received'
              WHERE id = p_expense_id;
              v_received := 1;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN v_received;
END;
$function$;

CREATE OR REPLACE FUNCTION public.receive_expense_item(p_expense_id integer, p_receipt_index integer, p_item_id bigint, p_qty numeric, p_source text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_meta      jsonb;
  v_has_array boolean;
  v_item      jsonb;
  v_patch     jsonb;
  v_all_done  boolean;
  v_venue     integer;
  v_item_venue integer;
  v_unit      text;
BEGIN
  IF NOT public.is_receiver() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  IF p_source NOT IN ('inventory', 'catering_store') THEN
    RAISE EXCEPTION 'Invalid source: %', p_source;
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'Received qty must be > 0 (got %)', p_qty;
  END IF;

  SELECT metadata INTO v_meta FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Expense % not found', p_expense_id; END IF;

  v_has_array := jsonb_typeof(v_meta->'item_receipts') = 'array';

  v_patch := jsonb_build_object(
    'resulting_item_id', p_item_id::text,
    'matched_source',    p_source,
    'qty_received',      p_qty,
    'received_by',       auth.uid()::text,
    'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  IF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.catering_store_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'catering_store_items % not found', p_item_id; END IF;
    UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + p_qty WHERE id = p_item_id;
    SELECT unit INTO v_unit FROM public.catering_store_items WHERE id = p_item_id;
  ELSE
    PERFORM 1 FROM public.inventory_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'inventory_items % not found', p_item_id; END IF;
    UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + p_qty WHERE id = p_item_id;
    SELECT unit INTO v_unit FROM public.inventory_items WHERE id = p_item_id;
  END IF;

  SELECT (CASE WHEN bool_and(venue_id IS NOT NULL) AND count(DISTINCT venue_id) = 1 THEN min(venue_id) ELSE NULL END)
    INTO v_venue FROM public.expense_allocations WHERE expense_id = p_expense_id;

  v_item_venue := NULL;
  IF v_has_array THEN
    BEGIN
      v_item_venue := ((v_meta->'item_receipts'->p_receipt_index)->>'venue_id')::integer;
    EXCEPTION WHEN OTHERS THEN
      v_item_venue := NULL;
    END;
  ELSE
    BEGIN
      v_item_venue := ((v_meta->'item_receipt')->>'venue_id')::integer;
    EXCEPTION WHEN OTHERS THEN
      v_item_venue := NULL;
    END;
  END IF;
  IF v_item_venue IS NULL THEN v_item_venue := v_venue; END IF;

  PERFORM public._stock_mv_purchase(p_source, p_item_id, v_item_venue, p_qty, (now() AT TIME ZONE 'Asia/Kolkata')::date, v_unit,
    p_expense_id => p_expense_id, p_expense_line_idx => p_receipt_index);

  IF v_has_array THEN
    v_item := v_meta->'item_receipts'->p_receipt_index;
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item at index % in item_receipts', p_receipt_index;
    END IF;
    IF (v_item->>'resulting_item_id') IS NOT NULL OR (v_item->>'cancel_reason') IS NOT NULL THEN
      RAISE EXCEPTION 'Item at index % already resolved', p_receipt_index;
    END IF;

    v_meta := jsonb_set(
      v_meta,
      ARRAY['item_receipts', p_receipt_index::text],
      v_item || v_patch
    );

    SELECT bool_and(
      (el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL
    ) INTO v_all_done
    FROM jsonb_array_elements(v_meta->'item_receipts') AS el;

    UPDATE public.expenses SET
      metadata            = v_meta,
      item_receipt_status = CASE WHEN v_all_done THEN 'received' ELSE 'pending' END
    WHERE id = p_expense_id;
  ELSE
    IF p_receipt_index <> 0 THEN
      RAISE EXCEPTION 'Legacy singular receipt only accepts index 0 (got %)', p_receipt_index;
    END IF;
    v_item := v_meta->'item_receipt';
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item_receipt on expense %', p_expense_id;
    END IF;
    UPDATE public.expenses SET
      metadata            = jsonb_set(v_meta, ARRAY['item_receipt'], v_item || v_patch),
      item_receipt_status = 'received'
    WHERE id = p_expense_id;
  END IF;
END;
$function$;

NOTIFY pgrst, 'reload schema';
