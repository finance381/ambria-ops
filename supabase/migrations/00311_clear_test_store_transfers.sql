-- One-time cleanup: every store_transfers row so far was a test entry made
-- while building/verifying the feature. Before deleting, reverse any
-- fulfilled transfer's allocation move (the only status that actually
-- touched venue_allocations/cs_venue_allocations), using the same internal
-- helper rpc_fulfil_store_transfer itself calls, with from/to swapped --
-- exactly what rpc_reverse_store_transfer does, minus leaving a 'reversed'
-- row behind. stock_movements rows tied to these transfers are deleted too
-- (its store_transfer_id FK has no ON DELETE CASCADE), and store_transfers'
-- own delete cascades to store_transfer_items.
DO $cleanup$
DECLARE
  v_line record;
BEGIN
  FOR v_line IN
    SELECT sti.item_source, sti.item_id, sti.item_name, sti.qty, st.from_venue_id, st.to_venue_id
    FROM public.store_transfer_items sti
    JOIN public.store_transfers st ON st.id = sti.store_transfer_id
    WHERE st.status = 'fulfilled'
  LOOP
    PERFORM public._store_transfer_move_alloc(
      v_line.item_source, v_line.item_id, v_line.item_name,
      v_line.to_venue_id, v_line.from_venue_id, v_line.qty
    );
  END LOOP;

  DELETE FROM public.stock_movements WHERE store_transfer_id IS NOT NULL;
  DELETE FROM public.store_transfers;
END
$cleanup$;

NOTIFY pgrst, 'reload schema';
