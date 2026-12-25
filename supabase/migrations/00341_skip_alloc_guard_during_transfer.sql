-- Store Transfer fulfil/reverse was permanently blocked for any item whose
-- allocation total had already drifted above its own (already-negative)
-- catalog qty -- confirmed live, Store Transfer #8 (slip 5706, PA -> ARC
-- Restro Palam): "CS allocation total (-0.25) exceeds item qty (-11.18)".
--
-- check_cs_allocation_sum/check_allocation_sum (00317) already exempt a
-- plain decrease (NEW.qty <= OLD.qty) for exactly this reason -- years of
-- pre-existing requisitions had let catalog qty drift deeply negative for
-- many items, unrelated to the write actually happening, so the guard would
-- otherwise block even a harmless decrease forever. 00317's own comment
-- said "Store Transfer's fulfil path is unaffected: its receiving venue's
-- leg is still a genuine increase and still goes through the check as
-- before" -- true at the time, but 00326 then deliberately let a transfer's
-- SENDING venue go negative too (to avoid blocking the transfer on a
-- shortfall), which means the allocation total across venues for an item
-- can itself sit below the catalog qty's own already-negative value before
-- a transfer even starts. A transfer moves the exact same qty from one
-- venue's allocation to another's -- the total across venues never changes
-- -- but the receiving leg (always an INSERT or a plain increase, so the
-- decrease exemption can never apply to it) puts the total back to that
-- same already-"over" starting point and gets rejected, forever, for every
-- future transfer of that item.
--
-- Since a transfer is net-zero company-wide, the guard's actual job --
-- don't let allocations promise more than the catalog has -- has nothing to
-- check here: whatever was already allocated stays exactly as allocated,
-- just at a different venue. _store_transfer_move_alloc now marks its own
-- writes with a transaction-local flag; both guard triggers skip their
-- check for the duration of that one transaction. Scoped to the
-- transaction only (set_config's third argument), not the session, so nei-
-- ther a manual allocation edit (AdminItems/InventoryForm) nor any other
-- write anywhere else is ever exempted.
CREATE OR REPLACE FUNCTION public.check_cs_allocation_sum()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  total_alloc NUMERIC;
  item_qty NUMERIC;
BEGIN
  IF current_setting('ambria.skip_alloc_guard', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.qty <= OLD.qty THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(SUM(qty), 0) INTO total_alloc
  FROM cs_venue_allocations
  WHERE item_id = NEW.item_id AND id != COALESCE(NEW.id, -1);

  total_alloc := total_alloc + NEW.qty;

  SELECT qty INTO item_qty
  FROM catering_store_items WHERE id = NEW.item_id;

  IF total_alloc > item_qty THEN
    RAISE EXCEPTION 'CS allocation total (%) exceeds item qty (%)', total_alloc, item_qty;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.check_allocation_sum()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  total_alloc NUMERIC;
  item_qty NUMERIC;
BEGIN
  IF current_setting('ambria.skip_alloc_guard', true) = 'on' THEN
    RETURN NEW;
  END IF;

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
$function$;

CREATE OR REPLACE FUNCTION public._store_transfer_move_alloc(p_source text, p_item_id bigint, p_item_name text, p_from_venue integer, p_to_venue integer, p_qty numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_left numeric := p_qty;
  r record;
  v_match_id bigint;
  v_match_qty numeric;
BEGIN
  -- Transaction-local (third argument true) -- cleared automatically at
  -- commit/rollback, never leaks to any other write in any other call.
  PERFORM set_config('ambria.skip_alloc_guard', 'on', true);

  IF p_source = 'inventory' THEN
    PERFORM 1 FROM public.venue_allocations WHERE item_id = p_item_id AND venue_id = p_from_venue FOR UPDATE;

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

    -- Not enough was on hand to fully drain -- land the shortfall as a
    -- negative venue-level row (same match/insert shape the receiver's
    -- side uses below) instead of blocking the transfer.
    IF v_left > 0 THEN
      SELECT id, qty INTO v_match_id, v_match_qty FROM public.venue_allocations
       WHERE item_id = p_item_id AND venue_id = p_from_venue
         AND sub_venue_id IS NULL AND sub_department_id IS NULL
       ORDER BY id LIMIT 1 FOR UPDATE;
      IF v_match_id IS NOT NULL THEN
        UPDATE public.venue_allocations SET qty = v_match_qty - v_left WHERE id = v_match_id;
      ELSE
        INSERT INTO public.venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
        VALUES (p_item_id, p_from_venue, NULL, NULL, -v_left);
      END IF;
    END IF;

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

    IF v_left > 0 THEN
      SELECT id, qty INTO v_match_id, v_match_qty FROM public.cs_venue_allocations
       WHERE item_id = p_item_id AND venue_id = p_from_venue
         AND sub_venue_id IS NULL AND sub_department_id IS NULL
       ORDER BY id LIMIT 1 FOR UPDATE;
      IF v_match_id IS NOT NULL THEN
        UPDATE public.cs_venue_allocations SET qty = v_match_qty - v_left WHERE id = v_match_id;
      ELSE
        INSERT INTO public.cs_venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
        VALUES (p_item_id, p_from_venue, NULL, NULL, -v_left);
      END IF;
    END IF;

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
$function$;
