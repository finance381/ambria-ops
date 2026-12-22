-- Follow-up to 00326 (letting a Store Transfer fulfil push a venue's stock
-- negative instead of blocking). Two things that fix unlocked:

-- 1. venue_allocations had a CHECK (qty > 0) left over from before negative
--    balances were ever possible (00010). 00326's negative-landing INSERT/
--    UPDATE was silently failing against this constraint -- the transfer
--    stayed blocked, just with a raw constraint error instead of the old
--    friendly message. cs_venue_allocations has no equivalent constraint,
--    confirmed live -- nothing to do there.
ALTER TABLE public.venue_allocations DROP CONSTRAINT venue_alloc_qty_positive;

-- 2. _stock_alloc_adjust (store requisition issuance, item-line edits, PO
--    receive-vs-requisitioned reconciliation) drains a venue's allocation
--    rows the same "delete if row.qty <= what's left" way 00326's helper
--    does, but had no idea a row could now be negative. A negative row
--    always satisfies "qty <= what's left", so it used to get deleted and
--    its deficit silently erased -- the opposite of 00326's whole point,
--    and reachable by ANY later consumption at that item+venue, not just
--    another transfer. Unlike 00326's helper, this function deliberately
--    lets a caller apply less than requested (the gap already has its own
--    reconciliation path via alloc_deducted_qty) rather than ever landing
--    a shortfall itself -- so the fix is narrower: skip negative/zero rows
--    entirely (leave them for a later stock movement to clean up) instead
--    of also teaching this function to create negative rows of its own.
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
                WHERE item_id = p_item_id AND venue_id = p_venue_id AND qty > 0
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
                WHERE item_id = p_item_id AND venue_id = p_venue_id AND qty > 0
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
