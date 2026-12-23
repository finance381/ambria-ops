-- Security review follow-up (F8): several tables carry INSERT/UPDATE/DELETE
-- RLS policies with USING/WITH CHECK (true), reachable by anyone holding the
-- public anon key, not just logged-in app users.
--
-- A first version of this migration also touched categories_insert,
-- sub_categories_insert and activity_logs' insert policy, assuming the state
-- tracked in migrations 00011/00015 was still current. It errored on a name
-- mismatch (activity_logs' real policy is named activity_logs_insert, not
-- logs_insert) and the whole batch rolled back (Supabase's SQL editor runs a
-- pasted block as one implicit transaction). A follow-up live pg_policy
-- query showed those three were already independently tightened on the live
-- database (categories_insert/sub_categories_insert already admin-only,
-- activity_logs_insert already WITH CHECK (user_id = auth.uid())) under
-- names that were never pushed back into migration history -- same
-- migration/live drift pattern confirmed repeatedly elsewhere this review.
-- Dropped from this migration since they need no further change.

-- stock_batches / stock_batch_allocations (migration 00066): INSERT and
-- DELETE confirmed still wide open live. Legitimate writers
-- (InventoryForm.jsx, AdminItems.jsx, StockBreakdown.jsx,
-- src/lib/stockBatches.js) are all logged-in app screens.
ALTER POLICY "stock_batches_insert" ON public.stock_batches
  WITH CHECK (auth.uid() IS NOT NULL);
ALTER POLICY "stock_batches_delete" ON public.stock_batches
  USING (auth.uid() IS NOT NULL);
ALTER POLICY "stock_batch_alloc_insert" ON public.stock_batch_allocations
  WITH CHECK (auth.uid() IS NOT NULL);
ALTER POLICY "stock_batch_alloc_delete" ON public.stock_batch_allocations
  USING (auth.uid() IS NOT NULL);

-- venue_allocations: insert/delete were already independently tightened live
-- (delete carries real ownership/category scoping via inventory_items;
-- insert requires auth.uid() IS NOT NULL) -- but update was missed and is
-- still wide open. Mirror delete's existing, already-decided scoping onto
-- update rather than inventing a separate rule for it.
ALTER POLICY "venue_alloc_update" ON venue_allocations
  USING (
    (user_role() = ANY (ARRAY['admin'::text, 'auditor'::text]))
    OR (EXISTS (
      SELECT 1 FROM inventory_items i
      WHERE i.id = venue_allocations.item_id
        AND (
          i.submitted_by = auth.uid()
          OR (
            user_can('review.dept.approve'::text)
            AND EXISTS (
              SELECT 1 FROM profiles p
              WHERE p.id = auth.uid() AND i.category_id = ANY (p.category_ids)
            )
          )
        )
    ))
  );

-- cs_venue_allocations: no tracked migration at all (same drift as
-- cs_venue_alloc_select, migration 00128's own comment already flagged this).
-- A live pg_policy query confirms cs_va_insert/cs_va_update/cs_va_delete are
-- all still wide open (true). Narrow fix only -- not mirroring
-- venue_alloc_delete's ownership clause here, since this table's item_id
-- joins catering_store_items, not inventory_items, and guessing at that join
-- risks getting it wrong; full ownership scoping for this table is a
-- separate follow-up, same as the one already flagged for stock_batches/
-- stock_batch_allocations.
ALTER POLICY "cs_va_insert" ON public.cs_venue_allocations
  WITH CHECK (auth.uid() IS NOT NULL);
ALTER POLICY "cs_va_update" ON public.cs_venue_allocations
  USING (auth.uid() IS NOT NULL);
ALTER POLICY "cs_va_delete" ON public.cs_venue_allocations
  USING (auth.uid() IS NOT NULL);
