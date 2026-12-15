-- Lets a user correct the qty and rate of an item-purchase line after
-- fn_auto_receive_expense (00287/00310) has already pulled it into stock --
-- previously ExpenseForm.jsx locked the whole item unconditionally the
-- instant any item_receipts[] line carried resulting_item_id/received_at,
-- which (since auto-receive fires with no human review step, immediately on
-- save) left effectively zero edit window for a typo'd qty or rate on any
-- item-purchase expense.
--
-- A rate-only correction is a pure metadata patch (v_item_purchase_history,
-- 00297, reads rate_paise live -- no stock-table side effects at all). A qty
-- correction also has to patch the catalog qty, the already-posted
-- stock_movements 'purchase' row for that line (UPDATE in place --
-- _stock_mv_purchase can't be reused: it's ON CONFLICT DO NOTHING, keyed
-- uniquely on (expense_id, expense_line_idx), so a second call for the same
-- line silently no-ops) and the venue allocation (_stock_alloc_adjust, which
-- is already delta-based and safe to call again).
--
-- This folds into fn_edit_expense (00244) rather than a separate RPC the
-- client calls alongside it, so the qty/rate correction, the expense amount
-- change and the wallet diff stay one atomic transaction, and the "old qty"
-- read for the delta is the database's own locked row, never the client's
-- (possibly stale) copy. Line identity, venue and category stay locked --
-- the merge below silently re-imposes the database's own values for those on
-- any already-resolved line, which also closes a pre-existing bug where the
-- edit-form serializer dropped qty_received/auto_received and the GV-only
-- source/gv_number keys on every save.

-- ═══════════════════════════════════════════════════════════════════════
-- A. Internal helper: applies a qty delta on one already-received
--    item-purchase line to the catalog qty, the venue allocation and the
--    posted stock_movements row. SECURITY DEFINER, called only from
--    fn_edit_expense below -- never exposed to authenticated/anon directly.
-- ═══════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public._expense_item_line_restock(
  p_expense_id bigint, p_line_idx integer, p_source text,
  p_item_id bigint, p_old_qty numeric, p_new_qty numeric)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_delta numeric;
  v_mv_id bigint;
  v_mv_venue integer;
  v_mv_backfill boolean;
  v_mv_qty numeric;
  v_found boolean;
  v_cur_qty numeric;
  v_blocked numeric;
BEGIN
  v_delta := p_new_qty - p_old_qty;
  IF v_delta = 0 THEN RETURN; END IF;

  IF p_source NOT IN ('inventory', 'catering_store') THEN
    RAISE EXCEPTION 'Unknown item_source %', p_source;
  END IF;

  SELECT id, venue_id, is_backfill, qty INTO v_mv_id, v_mv_venue, v_mv_backfill, v_mv_qty
    FROM public.stock_movements
   WHERE expense_id = p_expense_id AND expense_line_idx = p_line_idx
     AND movement_type = 'purchase' AND NOT is_reversal
   FOR UPDATE;

  IF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.catering_store_items WHERE id = p_item_id FOR UPDATE;
  ELSE
    PERFORM 1 FROM public.inventory_items WHERE id = p_item_id FOR UPDATE;
  END IF;
  v_found := FOUND;
  IF NOT v_found THEN
    RAISE EXCEPTION 'Catalog item % no longer exists -- stock can''t be adjusted', p_item_id;
  END IF;

  -- inventory_items has CHECK (qty < 0 OR blocked <= qty) (00073) -- a
  -- lowered qty that would land between 0 and an already-blocked amount
  -- would otherwise surface as a raw constraint-violation error. Checked
  -- here for a readable message instead; catering_store_items has no
  -- equivalent constraint.
  IF v_delta < 0 AND p_source = 'inventory' THEN
    SELECT COALESCE(qty, 0), COALESCE(blocked, 0) INTO v_cur_qty, v_blocked FROM public.inventory_items WHERE id = p_item_id;
    IF v_cur_qty + v_delta >= 0 AND v_cur_qty + v_delta < v_blocked THEN
      RAISE EXCEPTION 'Lowering this item''s qty by % would leave only % in stock, but % are already blocked for venues or requisitions -- reduce those first.',
        -v_delta, v_cur_qty + v_delta, v_blocked
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_delta > 0 THEN
    IF p_source = 'catering_store' THEN
      UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_delta WHERE id = p_item_id;
    ELSE
      UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_delta WHERE id = p_item_id;
    END IF;
    IF v_mv_id IS NOT NULL AND NOT v_mv_backfill THEN
      PERFORM public._stock_alloc_adjust(p_source, p_item_id, v_mv_venue, v_delta);
    END IF;
  ELSE
    IF v_mv_id IS NOT NULL AND NOT v_mv_backfill THEN
      PERFORM public._stock_alloc_adjust(p_source, p_item_id, v_mv_venue, v_delta);
    END IF;
    IF p_source = 'catering_store' THEN
      UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_delta WHERE id = p_item_id;
    ELSE
      UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_delta WHERE id = p_item_id;
    END IF;
  END IF;

  -- Correct the existing movement row in place rather than appending a
  -- second one -- same "fix history in place" convention as
  -- _stock_mv_sync_requisition (00305). A line with no movement row at all
  -- (backfilled, or resolved via the new-item path with no post) only gets
  -- the catalog qty adjusted; the gap shows up as Unreconciled, same as
  -- every other out-of-scope path this ledger already declines to chase.
  IF v_mv_id IS NOT NULL THEN
    UPDATE public.stock_movements
       SET qty = p_new_qty,
           note = concat_ws(' | ', note, format('qty edited %s -> %s at %s by %s',
             v_mv_qty, p_new_qty, to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI'), auth.uid()))
     WHERE id = v_mv_id;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._expense_item_line_restock(bigint, integer, text, bigint, numeric, numeric) FROM PUBLIC, authenticated, anon;

-- ═══════════════════════════════════════════════════════════════════════
-- B. fn_edit_expense (00244): CREATE OR REPLACE, copied from its live body,
--    with one merge block inserted before the UPDATE public.expenses --
--    everything else (auth/status checks, department resolution,
--    allocations replace, wallet diff) is untouched.
-- ═══════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.fn_edit_expense(p_expense_id bigint, p_expense jsonb, p_allocations jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_row public.expenses%ROWTYPE;
  v_old_status text;
  v_new_amount_paise bigint;
  v_new_cash_paise bigint;
  v_new_credit_paise bigint;
  v_new_wallet_spend bigint;
  v_old_wallet_spend bigint;
  v_wallet_diff bigint;
  v_expense_type_id bigint;
  v_entry_dept_id bigint;
  v_entry_dept_name text;
  v_et_dept_id bigint;
  v_et_sub_dept_id bigint;
  v_alloc jsonb;
  v_alloc_sum bigint := 0;
  v_final_allocations jsonb;
  -- Item-receipt qty/rate merge (00320)
  v_new_meta jsonb;
  v_old_items jsonb;
  v_new_items jsonb;
  v_has_resolved boolean;
  v_mi integer;
  v_old_line jsonb;
  v_new_line jsonb;
  v_merged jsonb;
  v_new_qty numeric;
  v_old_qty numeric;
  v_old_rate bigint;
  v_new_rate bigint;
  v_src text;
  v_iid bigint;
  v_old_recv numeric;
  v_changed boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;

  SELECT * INTO v_row FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;
  IF v_row.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'This expense was deleted';
  END IF;
  IF v_row.user_id <> auth.uid() THEN
    RAISE EXCEPTION 'Not your expense';
  END IF;
  IF v_row.status NOT IN ('recorded', 'flagged') THEN
    RAISE EXCEPTION 'This expense can no longer be edited (status: %)', v_row.status;
  END IF;

  v_old_status := v_row.status;
  v_new_amount_paise := COALESCE((p_expense->>'amount_paise')::bigint, 0);
  v_new_cash_paise := COALESCE((p_expense->>'payment_cash_paise')::bigint, 0);
  v_new_credit_paise := COALESCE((p_expense->>'payment_credit_paise')::bigint, 0);
  v_expense_type_id := NULLIF(p_expense->>'expense_type_id', '')::bigint;

  -- Same department resolution as fn_submit_expense (00243) -- before
  -- anything is written, so a bad department fails loudly instead of
  -- replacing allocations with an unresolvable remainder row.
  IF v_expense_type_id IS NOT NULL THEN
    SELECT department_id, sub_department_id INTO v_et_dept_id, v_et_sub_dept_id
    FROM public.expense_types WHERE id = v_expense_type_id;

    v_entry_dept_id := v_et_dept_id;
    IF v_entry_dept_id IS NULL AND v_et_sub_dept_id IS NOT NULL THEN
      SELECT department_id INTO v_entry_dept_id FROM public.sub_departments WHERE id = v_et_sub_dept_id;
    END IF;

    IF v_entry_dept_id IS NOT NULL THEN
      SELECT name INTO v_entry_dept_name FROM public.departments WHERE id = v_entry_dept_id;
      IF v_entry_dept_name IS NULL THEN
        RAISE EXCEPTION 'Expense type''s department #% could not be found -- it may be inactive or hidden. Ask an admin to check Categories > Departments before saving this edit.', v_entry_dept_id
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  -- Item-receipt qty/rate merge: a line the database already shows as
  -- resolved (resulting_item_id or cancel_reason set) always keeps its
  -- identity, venue, category and received_*/cancel_reason/GV keys exactly
  -- as stored -- the client's copy for those fields is ignored, closing the
  -- pre-existing gap where a stale-form save silently reverted a resolution
  -- made after the form loaded. Only qty and rate are taken from what was
  -- submitted, and a qty change on a line whose receipt matched the billed
  -- qty 1:1 also restocks the catalog/allocation/movement row by the delta.
  v_new_meta := p_expense->'metadata';
  v_old_items := v_row.metadata->'item_receipts';
  IF jsonb_typeof(v_old_items) = 'array' THEN
    SELECT bool_or((el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL)
      INTO v_has_resolved FROM jsonb_array_elements(v_old_items) AS el;

    IF v_has_resolved THEN
      v_new_items := v_new_meta->'item_receipts';
      -- IS DISTINCT FROM, not != -- an expense with no item_receipts key at
      -- all in the submitted metadata (e.g. this isn't even an item-purchase
      -- entry, but item_receipts got resolved/cancelled some other way, such
      -- as a GV line) makes jsonb_typeof(v_new_items) SQL NULL, and NULL != 'array'
      -- is itself NULL -- which IF treats as false, silently skipping this
      -- guard (and, further down, jsonb_set(NULL, ...) would have wiped
      -- metadata to NULL entirely).
      IF jsonb_typeof(v_new_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_new_items) != jsonb_array_length(v_old_items) THEN
        RAISE EXCEPTION 'Items on this expense are already in stock -- lines can''t be added or removed. Contact the store receiver.'
          USING ERRCODE = 'P0001';
      END IF;

      FOR v_mi IN 0 .. jsonb_array_length(v_old_items) - 1 LOOP
        v_old_line := v_old_items->v_mi;
        v_new_line := v_new_items->v_mi;

        IF (v_old_line->>'cancel_reason') IS NOT NULL THEN
          v_new_items := jsonb_set(v_new_items, ARRAY[v_mi::text], v_old_line);
          CONTINUE;
        END IF;
        IF (v_old_line->>'resulting_item_id') IS NULL THEN
          CONTINUE; -- not yet resolved -- the client's version stands, same as before
        END IF;

        -- Position-based matching (same convention the pre-existing
        -- serializer already used) assumes index i means the same logical
        -- line on both sides. That only holds while nothing resolved this
        -- line, or inserted/removed an earlier one, between this form being
        -- opened and this save -- which the client's own gating (lines can
        -- only be added/removed while itemsStructureLocked is false, i.e.
        -- before anything is resolved) should already rule out. Checked
        -- here too, since the client's submitted resulting_item_id for this
        -- position carries forward whatever it read at form-load time: if
        -- it doesn't match what's actually in the database now, something
        -- changed concurrently and position i no longer safely identifies
        -- the same line -- reject rather than silently restock/patch the
        -- wrong one.
        IF NULLIF(v_new_line->>'resulting_item_id', '') IS DISTINCT FROM NULLIF(v_old_line->>'resulting_item_id', '') THEN
          RAISE EXCEPTION 'Items on this expense changed after this form was opened -- reload and try again.'
            USING ERRCODE = 'P0001';
        END IF;

        v_merged := v_old_line;
        v_changed := false;
        v_new_qty := NULLIF(v_new_line->>'qty', '')::numeric;
        v_old_qty := NULLIF(v_old_line->>'qty', '')::numeric;
        v_old_rate := NULLIF(v_old_line->>'rate_paise', '')::bigint;
        v_new_rate := COALESCE(NULLIF(v_new_line->>'rate_paise', '')::bigint, v_old_rate);

        IF v_new_qty IS DISTINCT FROM v_old_qty THEN
          IF v_new_qty IS NULL OR v_new_qty <= 0 THEN
            RAISE EXCEPTION 'Qty for a received item must be greater than 0 -- to remove it, contact the store receiver.'
              USING ERRCODE = 'P0001';
          END IF;

          v_src := v_old_line->>'matched_source';
          v_iid := NULLIF(v_old_line->>'resulting_item_id', '')::bigint;
          IF v_src IN ('inventory', 'catering_store') AND v_iid IS NOT NULL THEN
            SELECT qty INTO v_old_recv FROM public.stock_movements
             WHERE expense_id = p_expense_id AND expense_line_idx = v_mi
               AND movement_type = 'purchase' AND NOT is_reversal;
            IF v_old_recv IS NULL THEN
              v_old_recv := COALESCE(NULLIF(v_old_line->>'qty_received', '')::numeric, v_old_qty);
            END IF;

            IF v_old_recv = v_old_qty THEN
              -- The billed qty and the physically received qty matched, so
              -- this is a genuine physical correction -- restock it.
              IF v_src = 'inventory' AND v_new_qty != trunc(v_new_qty) THEN
                RAISE EXCEPTION 'Qty must be in whole numbers for inventory items'
                  USING ERRCODE = 'P0001';
              END IF;
              PERFORM public._expense_item_line_restock(p_expense_id, v_mi, v_src, v_iid, v_old_recv, v_new_qty);
              v_merged := v_merged || jsonb_build_object(
                'qty_received', v_new_qty,
                'original_qty_received', COALESCE(v_old_line->'original_qty_received', to_jsonb(v_old_recv))
              );
            END IF;
            -- Else: the receiver had already counted a different physical
            -- qty than what was billed -- this edit is billing-only, no
            -- stock-table change (the physical count stands as entered).
          END IF;
          v_merged := v_merged || jsonb_build_object('qty', v_new_qty);
          v_changed := true;
        END IF;

        IF v_new_rate IS DISTINCT FROM v_old_rate THEN
          v_merged := v_merged || jsonb_build_object(
            'rate_paise', v_new_rate,
            'original_rate_paise', COALESCE(v_old_line->'original_rate_paise', v_old_line->'rate_paise')
          );
          v_changed := true;
        END IF;

        IF v_changed THEN
          v_merged := v_merged || jsonb_build_object(
            'line_total_paise', ROUND(COALESCE(v_new_qty, v_old_qty) * COALESCE(v_new_rate, 0)),
            'edited_at', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'edited_by', auth.uid()::text
          );
        END IF;

        v_new_items := jsonb_set(v_new_items, ARRAY[v_mi::text], v_merged);
      END LOOP;

      v_new_meta := jsonb_set(v_new_meta, ARRAY['item_receipts'], v_new_items);
    END IF;
  END IF;

  UPDATE public.expenses SET
    expense_type_id = v_expense_type_id,
    expense_sub_type_id = NULLIF(p_expense->>'expense_sub_type_id', '')::bigint,
    amount_paise = v_new_amount_paise,
    tax_paise = COALESCE((p_expense->>'tax_paise')::bigint, 0),
    payment_cash_paise = v_new_cash_paise,
    payment_credit_paise = v_new_credit_paise,
    payment_credit_cash_paise = COALESCE((p_expense->>'payment_credit_cash_paise')::bigint, 0),
    payment_credit_bank_paise = COALESCE((p_expense->>'payment_credit_bank_paise')::bigint, 0),
    payment_credit_mode = p_expense->>'payment_credit_mode',
    cash_due_date = NULLIF(p_expense->>'cash_due_date', '')::date,
    bank_due_date = NULLIF(p_expense->>'bank_due_date', '')::date,
    description = p_expense->>'description',
    expense_date = NULLIF(p_expense->>'expense_date', '')::date,
    event_id = NULLIF(p_expense->>'event_id', '')::bigint,
    extra_event_ids = CASE WHEN p_expense->'extra_event_ids' IS NOT NULL AND jsonb_typeof(p_expense->'extra_event_ids') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_expense->'extra_event_ids'))::bigint[]
      ELSE NULL END,
    metadata = v_new_meta,
    vendor_name = p_expense->>'vendor_name',
    travel_from = p_expense->>'travel_from',
    travel_to = p_expense->>'travel_to',
    travel_mode = p_expense->>'travel_mode',
    receipt_paths = CASE WHEN p_expense->'receipt_paths' IS NOT NULL AND jsonb_typeof(p_expense->'receipt_paths') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_expense->'receipt_paths'))
      ELSE NULL END
  WHERE id = p_expense_id;

  -- Allocations: sum what the client already resolved, add the server-
  -- computed remainder (same arithmetic as 00243), then replace the whole
  -- set atomically via the already-proven fn_replace_expense_allocations
  -- (00178/00183) -- nested inside this same transaction, so a failure
  -- there rolls back the expense field update above too, not just itself.
  FOR v_alloc IN SELECT * FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb))
  LOOP
    v_alloc_sum := v_alloc_sum + COALESCE((v_alloc->>'amount_paise')::bigint, 0);
  END LOOP;

  v_final_allocations := COALESCE(p_allocations, '[]'::jsonb);
  IF v_new_amount_paise - v_alloc_sum > 0 THEN
    IF v_entry_dept_id IS NULL THEN
      RAISE EXCEPTION 'This expense type has no department configured and % is unallocated -- ask an admin to set one, or allocate the full amount yourself before saving.', to_char((v_new_amount_paise - v_alloc_sum) / 100.0, 'FM999999999.00')
        USING ERRCODE = 'P0001';
    END IF;
    v_final_allocations := v_final_allocations || jsonb_build_array(jsonb_build_object(
      'department', v_entry_dept_name,
      'department_id', v_entry_dept_id,
      'venue_id', NULL,
      'expense_type_id', v_expense_type_id,
      'expense_sub_type_id', NULLIF(p_expense->>'expense_sub_type_id', '')::bigint,
      'amount_paise', v_new_amount_paise - v_alloc_sum,
      'remarks', NULL,
      'source', 'auto_default'
    ));
  END IF;

  PERFORM public.fn_replace_expense_allocations(p_expense_id, v_final_allocations);

  -- Wallet diff -- against the real net already debited (wallet_transactions),
  -- not the stored payment_cash_paise/amount_paise field, same reasoning as
  -- the pre-existing 00204 fix (that field only says what SHOULD have been
  -- debited, not what actually was).
  v_new_wallet_spend := CASE WHEN v_new_credit_paise > 0 THEN v_new_cash_paise ELSE v_new_amount_paise END;
  v_old_wallet_spend := COALESCE(public.fn_expense_wallet_debited_net(p_expense_id), 0);
  v_wallet_diff := v_new_wallet_spend - v_old_wallet_spend;

  -- A flagged expense was already refunded in full on Send back, and
  -- Resubmit debits the new amount -- a diff here was charged on top.
  IF v_old_status = 'flagged' THEN
    v_wallet_diff := 0;
  END IF;

  IF v_wallet_diff > 0 THEN
    PERFORM public.wallet_self_debit(
      v_wallet_diff,
      'Expense edited: +' || to_char(v_wallet_diff / 100.0, 'FM999999999.00') || ' pts',
      'expense', p_expense_id::text
    );
  ELSIF v_wallet_diff < 0 THEN
    PERFORM public.wallet_self_credit(
      -v_wallet_diff,
      'Expense edited: -' || to_char((-v_wallet_diff) / 100.0, 'FM999999999.00') || ' pts',
      'expense_refund', p_expense_id::text
    );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_edit_expense(bigint, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_edit_expense(bigint, jsonb, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
