-- Fulfilling a Store Transfer used to block outright when the sending
-- venue's own stock had already fallen short of what the transfer asks for
-- (e.g. the venue's own count was done late, or stock moved some other way
-- in the meantime) -- the fulfilling user had no way to proceed at all.
-- Letting the source venue's allocation go negative instead means the
-- transfer still posts, and the venue's stock honestly shows the deficit
-- (to be corrected by a later count/purchase) rather than silently
-- blocking the business process that depends on it.
--
-- Only the shared drain/land helper changes; rpc_fulfil_store_transfer and
-- rpc_reverse_store_transfer (00305) both already just call this with
-- from/to swapped, so both are fixed by the same change.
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
$function$
;
