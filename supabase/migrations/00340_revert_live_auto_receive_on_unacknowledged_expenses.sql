-- Retroactive cleanup for the auto-receive timing change (00339). Reverts
-- every item-purchase line that the OLD eager trigger (dropped in 00339)
-- auto-received before anyone acknowledged the expense, so these expenses
-- now hold the same "nothing received until acknowledged" invariant going
-- forward, and will auto-receive correctly, exactly once, when actually
-- acknowledged.
--
-- Scope, confirmed via a live read-only dry run before this migration was
-- written: status IN ('recorded','flagged'), line has cancel_reason IS
-- NULL, resulting_item_id IS NOT NULL, matched_source IN
-- ('inventory','catering_store'), auto_received = true, AND a live
-- (non-backfill) stock_movements 'purchase' row exists for that line.
-- 1,009 such lines across 171 expenses (all currently 'recorded' in
-- practice).
--
-- Deliberately EXCLUDED from this sweep: lines whose stock_movements row
-- is_backfill = true (~6,623 lines across ~1,209 additional expenses --
-- migration 00305's one-time historical backfill, representing inventory
-- that was genuinely already received in the real world before this
-- stock-tracking system existed; reverting those would subtract real,
-- already-settled stock, not fix this bug) and lines with no matching
-- stock_movements row at all (~15 lines -- pre-dates 00305's movement
-- tracking). Both are left completely untouched by this migration.
--
-- Decided with the user: a reversal that would drive an item's qty
-- negative is forced through -- allowed by inventory_items' own
-- CHECK (qty < 0 OR blocked <= qty) constraint (the dry run found zero of
-- these 1,009 lines would violate the blocked-amount side of that
-- constraint; 163 would go negative, meaning real-world consumption since
-- the phantom receive already exceeded what's being reversed here -- this
-- surfaces that, it doesn't cause it). A venue-allocation shortfall (635 of
-- 1,009) drains whatever is available via _stock_alloc_adjust's own
-- partial-drain contract and is not treated as an error.
--
-- Each expense is reverted in its own sub-transaction (BEGIN/EXCEPTION), so
-- one unexpected failure rolls back and skips only that expense (logged via
-- RAISE WARNING), never the whole sweep. Re-running this migration is
-- safe/idempotent: every WHERE clause re-checks live state, so a line
-- already reverted (auto_received no longer true, or status no longer
-- recorded/flagged) is simply skipped on a second run.

DO $$
DECLARE
  v_exp               record;
  v_meta              jsonb;
  v_items             jsonb;
  v_line              jsonb;
  v_idx               integer;
  v_source            text;
  v_item_id           bigint;
  v_mv                record;
  v_rev_qty           numeric;
  v_all_done          boolean;
  v_new_status        text;
  v_touched           boolean;
  v_reverted_lines    integer := 0;
  v_reverted_expenses integer := 0;
  v_skipped_expenses  integer := 0;
BEGIN
  FOR v_exp IN
    SELECT id FROM public.expenses WHERE status IN ('recorded', 'flagged') ORDER BY id
  LOOP
    BEGIN
      SELECT metadata INTO v_meta FROM public.expenses
        WHERE id = v_exp.id AND status IN ('recorded', 'flagged')
        FOR UPDATE;
      IF NOT FOUND THEN CONTINUE; END IF;

      v_touched := false;

      IF jsonb_typeof(v_meta->'item_receipts') = 'array' THEN
        v_items := v_meta->'item_receipts';

        FOR v_idx IN 0 .. jsonb_array_length(v_items) - 1 LOOP
          v_line := v_items->v_idx;
          CONTINUE WHEN (v_line->>'cancel_reason') IS NOT NULL;
          CONTINUE WHEN (v_line->>'resulting_item_id') IS NULL;
          CONTINUE WHEN NOT COALESCE((v_line->>'auto_received')::boolean, false);

          v_source := v_line->>'matched_source';
          CONTINUE WHEN v_source NOT IN ('inventory', 'catering_store');

          v_item_id := NULLIF(v_line->>'resulting_item_id', '')::bigint;
          CONTINUE WHEN v_item_id IS NULL;

          SELECT id, qty, venue_id, is_backfill INTO v_mv
            FROM public.stock_movements
           WHERE expense_id = v_exp.id AND expense_line_idx = v_idx
             AND movement_type = 'purchase' AND NOT is_reversal
           FOR UPDATE;
          CONTINUE WHEN NOT FOUND OR v_mv.is_backfill;

          v_rev_qty := v_mv.qty;

          IF v_source = 'catering_store' THEN
            PERFORM 1 FROM public.catering_store_items WHERE id = v_item_id FOR UPDATE;
          ELSE
            PERFORM 1 FROM public.inventory_items WHERE id = v_item_id FOR UPDATE;
          END IF;
          CONTINUE WHEN NOT FOUND;

          PERFORM public._stock_alloc_adjust(v_source, v_item_id, v_mv.venue_id, -v_rev_qty);

          IF v_source = 'catering_store' THEN
            UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) - v_rev_qty WHERE id = v_item_id;
          ELSE
            UPDATE public.inventory_items SET qty = COALESCE(qty, 0) - v_rev_qty WHERE id = v_item_id;
          END IF;

          DELETE FROM public.stock_movements WHERE id = v_mv.id;

          v_line := (v_line - 'resulting_item_id' - 'received_by' - 'received_at'
                            - 'auto_received' - 'qty_received' - 'original_qty_received')
                    || jsonb_build_object(
                         'auto_receive_reverted_at', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                         'auto_receive_reverted_qty', v_rev_qty
                       );
          v_items := jsonb_set(v_items, ARRAY[v_idx::text], v_line);
          v_reverted_lines := v_reverted_lines + 1;
          v_touched := true;
        END LOOP;

        IF v_touched THEN
          v_meta := jsonb_set(v_meta, ARRAY['item_receipts'], v_items);
          SELECT bool_and((el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL)
            INTO v_all_done FROM jsonb_array_elements(v_items) AS el;
          v_new_status := CASE WHEN v_all_done THEN 'received' ELSE 'pending' END;

          UPDATE public.expenses SET metadata = v_meta, item_receipt_status = v_new_status
          WHERE id = v_exp.id;
          v_reverted_expenses := v_reverted_expenses + 1;
        END IF;

      ELSIF (v_meta ? 'item_receipt') THEN
        v_line := v_meta->'item_receipt';
        IF (v_line->>'cancel_reason') IS NULL
           AND (v_line->>'resulting_item_id') IS NOT NULL
           AND COALESCE((v_line->>'auto_received')::boolean, false)
        THEN
          v_source := v_line->>'matched_source';
          IF v_source IN ('inventory', 'catering_store') THEN
            v_item_id := NULLIF(v_line->>'resulting_item_id', '')::bigint;
            IF v_item_id IS NOT NULL THEN
              SELECT id, qty, venue_id, is_backfill INTO v_mv
                FROM public.stock_movements
               WHERE expense_id = v_exp.id AND expense_line_idx = 0
                 AND movement_type = 'purchase' AND NOT is_reversal
               FOR UPDATE;

              IF FOUND AND NOT v_mv.is_backfill THEN
                v_rev_qty := v_mv.qty;

                IF v_source = 'catering_store' THEN
                  PERFORM 1 FROM public.catering_store_items WHERE id = v_item_id FOR UPDATE;
                ELSE
                  PERFORM 1 FROM public.inventory_items WHERE id = v_item_id FOR UPDATE;
                END IF;

                IF FOUND THEN
                  PERFORM public._stock_alloc_adjust(v_source, v_item_id, v_mv.venue_id, -v_rev_qty);

                  IF v_source = 'catering_store' THEN
                    UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) - v_rev_qty WHERE id = v_item_id;
                  ELSE
                    UPDATE public.inventory_items SET qty = COALESCE(qty, 0) - v_rev_qty WHERE id = v_item_id;
                  END IF;

                  DELETE FROM public.stock_movements WHERE id = v_mv.id;

                  v_line := (v_line - 'resulting_item_id' - 'received_by' - 'received_at'
                                    - 'auto_received' - 'qty_received' - 'original_qty_received')
                            || jsonb_build_object(
                                 'auto_receive_reverted_at', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                 'auto_receive_reverted_qty', v_rev_qty
                               );

                  UPDATE public.expenses SET
                    metadata = jsonb_set(v_meta, ARRAY['item_receipt'], v_line),
                    item_receipt_status = 'pending'
                  WHERE id = v_exp.id;

                  v_reverted_lines := v_reverted_lines + 1;
                  v_reverted_expenses := v_reverted_expenses + 1;
                END IF;
              END IF;
            END IF;
          END IF;
        END IF;
      END IF;

    EXCEPTION WHEN OTHERS THEN
      v_skipped_expenses := v_skipped_expenses + 1;
      RAISE WARNING 'Skipped expense % -- %', v_exp.id, SQLERRM;
    END;
  END LOOP;

  RAISE NOTICE 'Reverted % line(s) across % expense(s); skipped % expense(s) on error.',
    v_reverted_lines, v_reverted_expenses, v_skipped_expenses;
END $$;

-- Verification: should return zero rows (any remaining auto_received line
-- on a still-recorded/flagged expense is either backfilled, has no
-- movement row, or was skipped above and needs manual attention). Covers
-- both the array shape and the legacy singular shape -- the DO block above
-- reverts both, so the verification must check both too.
SELECT e.id, e.status, e.deleted_at, ord.i - 1 AS line_idx, ord.ir->>'matched_source' AS matched_source
FROM public.expenses e
CROSS JOIN LATERAL jsonb_array_elements(e.metadata->'item_receipts') WITH ORDINALITY AS ord(ir, i)
WHERE e.status IN ('recorded', 'flagged')
  AND jsonb_typeof(e.metadata->'item_receipts') = 'array'
  AND (ord.ir->>'cancel_reason') IS NULL
  AND (ord.ir->>'resulting_item_id') IS NOT NULL
  AND COALESCE((ord.ir->>'auto_received')::boolean, false) = true
  AND EXISTS (
    SELECT 1 FROM public.stock_movements sm
     WHERE sm.expense_id = e.id AND sm.expense_line_idx = ord.i - 1
       AND sm.movement_type = 'purchase' AND NOT sm.is_reversal AND NOT sm.is_backfill
  )
UNION ALL
SELECT e.id, e.status, e.deleted_at, 0 AS line_idx, e.metadata->'item_receipt'->>'matched_source' AS matched_source
FROM public.expenses e
WHERE e.status IN ('recorded', 'flagged')
  AND jsonb_typeof(e.metadata->'item_receipts') IS DISTINCT FROM 'array'
  AND (e.metadata ? 'item_receipt')
  AND (e.metadata->'item_receipt'->>'cancel_reason') IS NULL
  AND (e.metadata->'item_receipt'->>'resulting_item_id') IS NOT NULL
  AND COALESCE((e.metadata->'item_receipt'->>'auto_received')::boolean, false) = true
  AND EXISTS (
    SELECT 1 FROM public.stock_movements sm
     WHERE sm.expense_id = e.id AND sm.expense_line_idx = 0
       AND sm.movement_type = 'purchase' AND NOT sm.is_reversal AND NOT sm.is_backfill
  );
