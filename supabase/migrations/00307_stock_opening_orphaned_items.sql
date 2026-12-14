-- 00305's section G Unassigned-bucket opening rows looped FROM
-- inventory_items/catering_store_items, so a catalog item deleted before
-- this migration ran -- but still referenced by old purchase_order_items/
-- store_requisition_items/store_transfer rows, since item_id has no FK to
-- either catalog table (00073) -- never got visited, and its backfilled
-- movements never got a balancing row. 00305 itself is fixed (same
-- FULL OUTER JOIN already used for the per-venue blocks, now applied to the
-- Unassigned blocks too) for any future apply, but that fix can't retroactively
-- touch a database 00305 already ran against -- confirmed live: items 2813
-- and 2648 (inventory) sit at Unassigned closing 100 and -1 respectively,
-- live 0 for both (neither exists in inventory_items any more).
--
-- Deleted items never surface in the Stock summary UI (it only ever renders
-- rows for catalog items it can load name/unit/category for), so this has no
-- visible effect on anyone's screen -- it only restores the "computed ==
-- live" invariant for direct queries/totals against stock_movements. Written
-- to find and correct every such item (not just the two seen above, in case
-- there are others with a coincidentally-already-zero balance or on the
-- catering_store side), and safe to run more than once: once corrected, a
-- re-run's SUM is already 0 and the HAVING clause skips it.
DO $fix_orphans$
DECLARE
  v_open_date date;
BEGIN
  SELECT MIN(business_date) INTO v_open_date FROM public.stock_movements;

  INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, is_backfill)
  SELECT 'inventory', sm.item_id, NULL, 'opening', -SUM(sm.qty), v_open_date, true
  FROM public.stock_movements sm
  WHERE sm.item_source = 'inventory' AND sm.venue_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.inventory_items i WHERE i.id = sm.item_id)
  GROUP BY sm.item_id
  HAVING SUM(sm.qty) <> 0;

  INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, is_backfill)
  SELECT 'catering_store', sm.item_id, NULL, 'opening', -SUM(sm.qty), v_open_date, true
  FROM public.stock_movements sm
  WHERE sm.item_source = 'catering_store' AND sm.venue_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.catering_store_items c WHERE c.id = sm.item_id)
  GROUP BY sm.item_id
  HAVING SUM(sm.qty) <> 0;
END
$fix_orphans$;

NOTIFY pgrst, 'reload schema';
