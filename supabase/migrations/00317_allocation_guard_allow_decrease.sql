-- check_cs_allocation_sum / check_allocation_sum (pre-existing triggers,
-- not previously in any tracked migration) unconditionally recompute the
-- allocation total on every INSERT/UPDATE and raise if it exceeds the
-- catalog qty -- with no regard for whether this particular write is an
-- increase or a decrease. Store Requisition's new allocation drawdown
-- (00305, _stock_alloc_adjust) only ever decreases a row's own qty on this
-- path, but for any item whose catalog qty has already drifted negative
-- (years of pre-existing requisitions lowering qty without ever touching
-- allocations -- see 00305's own notes), no positive allocation sum can
-- ever be <= a negative qty, so the guard now blocks every single
-- requisition that touches such an item, forever -- confirmed live:
-- "CS allocation total (0.9) exceeds item qty (-644.62)" on a plain
-- requisition submit.
--
-- A strict decrease of this row's own qty can never make the total worse
-- than it already was -- it only ever moves the total down, same
-- direction the guard is trying to enforce. Skipping the check on a
-- decrease is exactly the "requisitions never block, drift just shows up
-- as Unreconciled" design already called for elsewhere in this feature.
-- Store Transfer's fulfil path is unaffected: its receiving venue's leg is
-- still a genuine increase and still goes through the check as before.
CREATE OR REPLACE FUNCTION public.check_cs_allocation_sum()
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
  total_alloc INTEGER;
  item_qty INTEGER;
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
$function$;
