-- Auto-receive: an expense's item_receipts[] line that the submitter
-- already matched to an existing catalog item (matched_item_id/
-- matched_source set) no longer waits in the Item Receipts queue for
-- someone to confirm it — it's received the moment the expense is saved,
-- the exact same effect receive_expense_item() already has (bump the
-- matched item's qty, stamp the line resolved), just fired automatically
-- instead of by a human with inventory.add. A line with NO match (needs a
-- brand-new catalog item created) is left untouched — that still needs a
-- human to pick a name/unit/category/department, so it still surfaces in
-- the queue exactly as before.
--
-- fn_auto_receive_expense is intentionally NOT granted to authenticated —
-- unlike receive_expense_item it does not check is_receiver(), since the
-- whole point is to run unconditionally for whoever submitted the expense.
-- It's reachable only via the triggers below (fires inside the same
-- transaction as the expense's own insert/update) and via this migration's
-- one-time backlog sweep.
--
-- Never raises: both call sites run inside the same transaction as the
-- expense's own write, so an unexpected/malformed line must never block
-- that from saving — defensive per-line guards skip anything that doesn't
-- look right, leaving that one line pending for manual resolution exactly
-- as if auto-receive hadn't run at all.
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
BEGIN
  SELECT metadata INTO v_meta
    FROM public.expenses
    WHERE id = p_expense_id AND item_receipt_status = 'pending'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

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

      IF v_source = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
      ELSE
        UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
      END IF;
      IF NOT FOUND THEN CONTINUE; END IF; -- matched item no longer exists -- leave line pending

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
            IF v_source = 'catering_store' THEN
              UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
            ELSE
              UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
            END IF;
            IF FOUND THEN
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

-- Trigger wrapper: swallows any unexpected error so auto-receive can never
-- block the expense's own insert/update, no matter what.
CREATE OR REPLACE FUNCTION public.trg_auto_receive_expense_item_receipts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  BEGIN
    PERFORM public.fn_auto_receive_expense(NEW.id);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_expenses_auto_receive_insert ON public.expenses;
CREATE TRIGGER trg_expenses_auto_receive_insert
  AFTER INSERT ON public.expenses
  FOR EACH ROW WHEN (NEW.item_receipt_status = 'pending')
  EXECUTE FUNCTION public.trg_auto_receive_expense_item_receipts();

DROP TRIGGER IF EXISTS trg_expenses_auto_receive_update ON public.expenses;
CREATE TRIGGER trg_expenses_auto_receive_update
  AFTER UPDATE OF metadata ON public.expenses
  FOR EACH ROW WHEN (NEW.item_receipt_status = 'pending')
  EXECUTE FUNCTION public.trg_auto_receive_expense_item_receipts();

-- One-time backlog clear-out: auto-receive every already-matched pending
-- line that piled up before this migration ran. Unmatched lines (need a
-- brand-new catalog item) are left exactly as they are -- still pending,
-- still in the Item Receipts queue, same as going forward.
DO $$
DECLARE
  r record;
  v_count integer := 0;
  v_got integer;
BEGIN
  FOR r IN SELECT id FROM public.expenses WHERE item_receipt_status = 'pending' LOOP
    v_got := public.fn_auto_receive_expense(r.id);
    IF v_got > 0 THEN v_count := v_count + 1; END IF;
  END LOOP;
  RAISE NOTICE 'Auto-received matched item receipt lines on % expense(s).', v_count;
END $$;

NOTIFY pgrst, 'reload schema';
