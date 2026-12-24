-- Moves the automatic "auto-receive" of an expense's item-purchase lines
-- (bump catalog qty, post a stock_movements row, adjust venue allocation --
-- fn_auto_receive_expense, 00287/00310) from firing on INSERT/metadata
-- UPDATE regardless of review status, to firing only once the expense is
-- actually acknowledged (status -> 'acknowledged'). Users were making
-- data-entry mistakes (wrong item matched) that corrupted live inventory
-- the instant the expense was saved, with no edit window: fn_edit_expense
-- (00244/00320/00321) hard-locks item lines from being added/removed the
-- moment any line is auto-received.
--
-- Confirmed against the live DB on 2026-12-24: fn_auto_receive_expense,
-- fn_acknowledge_expense, fn_edit_expense, receive_expense_item,
-- link_expense_to_new_item, list_pending_expense_receipts and
-- count_pending_expense_receipts all match this migration's starting
-- assumptions (fn_deduct_expense carries an extra deduction-cap check not
-- reflected in 00272's text, untouched by this change). Every function
-- recreated below is reproduced from its live body with only the stated
-- addition -- nothing else changed.
--
-- Deliberately NOT applied to a transition into 'deducted' -- only
-- 'acknowledged' auto-receives (decided with the user). A deducted
-- expense's items can still reach inventory via the manual Item Receipts
-- queue, which is why that queue is gated to ('acknowledged','deducted')
-- below, not just 'acknowledged' -- otherwise a deducted expense's items
-- could never reach inventory by any path.
--
-- A separate migration (reviewed and run only after this one is deployed
-- and verified) will retroactively revert every already-auto-received line
-- on a still-recorded/flagged expense back to pending, so it auto-receives
-- correctly, exactly once, when actually acknowledged. A live count taken
-- before this migration: 1392 expenses / 7561 lines recorded, 5 expenses /
-- 15 lines recorded-but-soft-deleted, 5 expenses / 44 lines flagged.

-- ═══════════════════════════════════════════════════════════════════════
-- A. Trigger timing: drop the insert-time trigger, narrow the metadata-
--    update trigger to acknowledged-only, add a status-transition trigger
--    that fires only on recorded/flagged -> acknowledged.
-- ═══════════════════════════════════════════════════════════════════════
DROP TRIGGER IF EXISTS trg_expenses_auto_receive_insert ON public.expenses;

DROP TRIGGER IF EXISTS trg_expenses_auto_receive_update ON public.expenses;
CREATE TRIGGER trg_expenses_auto_receive_update
  AFTER UPDATE OF metadata ON public.expenses
  FOR EACH ROW WHEN (NEW.item_receipt_status = 'pending' AND NEW.status = 'acknowledged')
  EXECUTE FUNCTION public.trg_auto_receive_expense_item_receipts();

DROP TRIGGER IF EXISTS trg_expenses_auto_receive_on_acknowledge ON public.expenses;
CREATE TRIGGER trg_expenses_auto_receive_on_acknowledge
  AFTER UPDATE OF status ON public.expenses
  FOR EACH ROW WHEN (
    NEW.status = 'acknowledged'
    AND OLD.status IS DISTINCT FROM 'acknowledged'
    AND NEW.item_receipt_status = 'pending'
    AND NEW.deleted_at IS NULL
  )
  EXECUTE FUNCTION public.trg_auto_receive_expense_item_receipts();

-- ═══════════════════════════════════════════════════════════════════════
-- B. fn_edit_expense: recompute item_receipt_status so adding/removing
--    item-purchase lines on an expense that wasn't originally one (NULL),
--    or clearing its lines out entirely, doesn't leave a stale value the
--    acknowledge-time trigger above would never see. Only the DECLARE
--    block, the new IF block right before the final UPDATE, and that
--    UPDATE's SET list changed -- everything else is the live body,
--    copied verbatim.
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
  v_new_item_receipt_status text;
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

  v_new_meta := p_expense->'metadata';
  v_old_items := v_row.metadata->'item_receipts';
  IF jsonb_typeof(v_old_items) = 'array' THEN
    SELECT bool_or((el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL)
      INTO v_has_resolved FROM jsonb_array_elements(v_old_items) AS el;

    IF v_has_resolved THEN
      v_new_items := v_new_meta->'item_receipts';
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
          CONTINUE;
        END IF;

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
              PERFORM public._expense_item_line_restock(p_expense_id, v_mi, v_src, v_iid, v_old_recv, v_new_qty);
              v_merged := v_merged || jsonb_build_object(
                'qty_received', v_new_qty,
                'original_qty_received', COALESCE(v_old_line->'original_qty_received', to_jsonb(v_old_recv))
              );
            END IF;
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

  -- Recompute item_receipt_status so a line added/removed on an expense
  -- that wasn't originally an item-purchase one (NULL), or that had every
  -- line removed, still correctly reaches (or stops expecting) the
  -- acknowledge-time auto-receive trigger above. Only applies while
  -- nothing is resolved yet -- an already-resolved expense's status is
  -- left exactly as the receive path set it, same as before this change.
  IF COALESCE(v_has_resolved, false) THEN
    v_new_item_receipt_status := v_row.item_receipt_status;
  ELSIF jsonb_typeof(v_new_meta->'item_receipts') = 'array' AND jsonb_array_length(v_new_meta->'item_receipts') > 0 THEN
    v_new_item_receipt_status := 'pending';
  ELSIF v_row.item_receipt_status = 'pending' THEN
    v_new_item_receipt_status := NULL;
  ELSE
    v_new_item_receipt_status := v_row.item_receipt_status;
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
    item_receipt_status = v_new_item_receipt_status,
    vendor_name = p_expense->>'vendor_name',
    travel_from = p_expense->>'travel_from',
    travel_to = p_expense->>'travel_to',
    travel_mode = p_expense->>'travel_mode',
    receipt_paths = CASE WHEN p_expense->'receipt_paths' IS NOT NULL AND jsonb_typeof(p_expense->'receipt_paths') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_expense->'receipt_paths'))
      ELSE NULL END
  WHERE id = p_expense_id;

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

  v_new_wallet_spend := CASE WHEN v_new_credit_paise > 0 THEN v_new_cash_paise ELSE v_new_amount_paise END;
  v_old_wallet_spend := COALESCE(public.fn_expense_wallet_debited_net(p_expense_id), 0);
  v_wallet_diff := v_new_wallet_spend - v_old_wallet_spend;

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

-- ═══════════════════════════════════════════════════════════════════════
-- C. Manual receive paths (Item Receipts queue): gate to expenses that
--    have actually been reviewed -- nothing enters inventory, by any path,
--    before an expense is acknowledged or deducted.
-- ═══════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.list_pending_expense_receipts(p_limit integer DEFAULT 20, p_offset integer DEFAULT 0, p_search text DEFAULT NULL::text, p_submitter_id uuid DEFAULT NULL::uuid, p_date_from date DEFAULT NULL::date, p_date_to date DEFAULT NULL::date, p_match_state text DEFAULT NULL::text)
RETURNS TABLE(id integer, receipt_index integer, item_receipt jsonb, line_amount_paise bigint, amount_paise bigint, tax_paise bigint, expense_date date, description text, created_at timestamp with time zone, submitter_name text)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT NULL::integer, NULL::integer, NULL::jsonb, NULL::bigint, NULL::bigint,
         NULL::bigint, NULL::date, NULL::text, NULL::timestamptz, NULL::text
  WHERE NOT COALESCE(is_receiver(), false)
  UNION ALL
  (
    WITH raw AS (
      -- Plural array shape
      SELECT
        e.id,
        (ord.i - 1)::integer                                    AS receipt_index,
        ord.ir                                                   AS item_receipt,
        COALESCE((ord.ir->>'line_total_paise')::bigint, 0)       AS line_amount_paise,
        e.amount_paise::bigint                                   AS amount_paise,
        COALESCE(e.tax_paise, 0)::bigint                         AS tax_paise,
        e.expense_date,
        e.description,
        e.created_at,
        e.user_id,
        p.name                                                   AS submitter_name
      FROM expenses e
      LEFT JOIN profiles p ON p.id = e.user_id
      CROSS JOIN LATERAL jsonb_array_elements(e.metadata->'item_receipts')
                         WITH ORDINALITY AS ord(ir, i)
      WHERE e.item_receipt_status = 'pending'
        AND e.status IN ('acknowledged', 'deducted')
        AND e.deleted_at IS NULL
        AND jsonb_typeof(e.metadata->'item_receipts') = 'array'
        AND (ord.ir->>'resulting_item_id') IS NULL
        AND (ord.ir->>'cancel_reason')     IS NULL
      UNION ALL
      -- Legacy singular shape
      SELECT
        e.id,
        0                                                        AS receipt_index,
        e.metadata->'item_receipt'                               AS item_receipt,
        e.amount_paise::bigint                                   AS line_amount_paise,
        e.amount_paise::bigint                                   AS amount_paise,
        COALESCE(e.tax_paise, 0)::bigint                         AS tax_paise,
        e.expense_date,
        e.description,
        e.created_at,
        e.user_id,
        p.name                                                   AS submitter_name
      FROM expenses e
      LEFT JOIN profiles p ON p.id = e.user_id
      WHERE e.item_receipt_status = 'pending'
        AND e.status IN ('acknowledged', 'deducted')
        AND e.deleted_at IS NULL
        AND jsonb_typeof(e.metadata->'item_receipts') IS DISTINCT FROM 'array'
        AND (e.metadata ? 'item_receipt')
        AND (e.metadata->'item_receipt'->>'resulting_item_id') IS NULL
        AND (e.metadata->'item_receipt'->>'cancel_reason')     IS NULL
    )
    SELECT id, receipt_index, item_receipt, line_amount_paise, amount_paise,
           tax_paise, expense_date, description, created_at, submitter_name
    FROM raw
    WHERE
      COALESCE(is_receiver(), false)
      AND (p_submitter_id IS NULL OR user_id = p_submitter_id)
      AND (p_date_from IS NULL OR expense_date >= p_date_from)
      AND (p_date_to   IS NULL OR expense_date <= p_date_to)
      AND (p_search IS NULL OR p_search = '' OR
           (item_receipt->>'query') ILIKE '%' || p_search || '%' OR
           (item_receipt->>'notes') ILIKE '%' || p_search || '%' OR
           description              ILIKE '%' || p_search || '%' OR
           submitter_name           ILIKE '%' || p_search || '%')
      AND (p_match_state IS NULL OR p_match_state = '' OR
           (p_match_state = 'matched' AND (item_receipt->>'matched_item_id') IS NOT NULL) OR
           (p_match_state = 'new'     AND (item_receipt->>'matched_item_id') IS NULL))
    ORDER BY created_at DESC
    LIMIT  p_limit
    OFFSET p_offset
  );
$function$;

CREATE OR REPLACE FUNCTION public.count_pending_expense_receipts()
RETURNS bigint
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_array_count    bigint;
  v_singular_count bigint;
BEGIN
  IF NOT COALESCE(is_receiver(), false) THEN RETURN 0; END IF;

  -- Plural array — one row per pending item
  SELECT COUNT(*) INTO v_array_count
  FROM expenses e
  CROSS JOIN LATERAL jsonb_array_elements(e.metadata->'item_receipts') AS ir
  WHERE e.item_receipt_status = 'pending'
    AND e.status IN ('acknowledged', 'deducted')
    AND e.deleted_at IS NULL
    AND jsonb_typeof(e.metadata->'item_receipts') = 'array'
    AND (ir->>'resulting_item_id') IS NULL
    AND (ir->>'cancel_reason')     IS NULL;

  -- Legacy singular — one row per pending expense
  SELECT COUNT(*) INTO v_singular_count
  FROM expenses e
  WHERE e.item_receipt_status = 'pending'
    AND e.status IN ('acknowledged', 'deducted')
    AND e.deleted_at IS NULL
    AND jsonb_typeof(e.metadata->'item_receipts') IS DISTINCT FROM 'array'
    AND (e.metadata ? 'item_receipt')
    AND (e.metadata->'item_receipt'->>'resulting_item_id') IS NULL
    AND (e.metadata->'item_receipt'->>'cancel_reason')     IS NULL;

  RETURN COALESCE(v_array_count, 0) + COALESCE(v_singular_count, 0);
END;
$function$;

CREATE OR REPLACE FUNCTION public.receive_expense_item(p_expense_id integer, p_receipt_index integer, p_item_id bigint, p_qty numeric, p_source text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_meta      jsonb;
  v_status    text;
  v_has_array boolean;
  v_item      jsonb;
  v_patch     jsonb;
  v_all_done  boolean;
  v_venue     integer;
  v_item_venue integer;
  v_unit      text;
BEGIN
  IF NOT public.is_receiver() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  IF p_source NOT IN ('inventory', 'catering_store') THEN
    RAISE EXCEPTION 'Invalid source: %', p_source;
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'Received qty must be > 0 (got %)', p_qty;
  END IF;

  SELECT metadata, status INTO v_meta, v_status FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Expense % not found', p_expense_id; END IF;
  IF v_status NOT IN ('acknowledged', 'deducted') THEN
    RAISE EXCEPTION 'This expense hasn''t been acknowledged yet -- items are received once it is accepted.'
      USING ERRCODE = 'P0001';
  END IF;

  v_has_array := jsonb_typeof(v_meta->'item_receipts') = 'array';

  v_patch := jsonb_build_object(
    'resulting_item_id', p_item_id::text,
    'matched_source',    p_source,
    'qty_received',      p_qty,
    'received_by',       auth.uid()::text,
    'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  IF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.catering_store_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'catering_store_items % not found', p_item_id; END IF;
    UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + p_qty WHERE id = p_item_id;
    SELECT unit INTO v_unit FROM public.catering_store_items WHERE id = p_item_id;
  ELSE
    PERFORM 1 FROM public.inventory_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'inventory_items % not found', p_item_id; END IF;
    UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + p_qty WHERE id = p_item_id;
    SELECT unit INTO v_unit FROM public.inventory_items WHERE id = p_item_id;
  END IF;

  SELECT (CASE WHEN bool_and(venue_id IS NOT NULL) AND count(DISTINCT venue_id) = 1 THEN min(venue_id) ELSE NULL END)
    INTO v_venue FROM public.expense_allocations WHERE expense_id = p_expense_id;

  v_item_venue := NULL;
  IF v_has_array THEN
    BEGIN
      v_item_venue := ((v_meta->'item_receipts'->p_receipt_index)->>'venue_id')::integer;
    EXCEPTION WHEN OTHERS THEN
      v_item_venue := NULL;
    END;
  ELSE
    BEGIN
      v_item_venue := ((v_meta->'item_receipt')->>'venue_id')::integer;
    EXCEPTION WHEN OTHERS THEN
      v_item_venue := NULL;
    END;
  END IF;
  IF v_item_venue IS NULL THEN v_item_venue := v_venue; END IF;

  PERFORM public._stock_mv_purchase(p_source, p_item_id, v_item_venue, p_qty, (now() AT TIME ZONE 'Asia/Kolkata')::date, v_unit,
    p_expense_id => p_expense_id, p_expense_line_idx => p_receipt_index);

  IF v_has_array THEN
    v_item := v_meta->'item_receipts'->p_receipt_index;
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item at index % in item_receipts', p_receipt_index;
    END IF;
    IF (v_item->>'resulting_item_id') IS NOT NULL OR (v_item->>'cancel_reason') IS NOT NULL THEN
      RAISE EXCEPTION 'Item at index % already resolved', p_receipt_index;
    END IF;

    v_meta := jsonb_set(
      v_meta,
      ARRAY['item_receipts', p_receipt_index::text],
      v_item || v_patch
    );

    SELECT bool_and(
      (el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL
    ) INTO v_all_done
    FROM jsonb_array_elements(v_meta->'item_receipts') AS el;

    UPDATE public.expenses SET
      metadata            = v_meta,
      item_receipt_status = CASE WHEN v_all_done THEN 'received' ELSE 'pending' END
    WHERE id = p_expense_id;
  ELSE
    IF p_receipt_index <> 0 THEN
      RAISE EXCEPTION 'Legacy singular receipt only accepts index 0 (got %)', p_receipt_index;
    END IF;
    v_item := v_meta->'item_receipt';
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item_receipt on expense %', p_expense_id;
    END IF;
    UPDATE public.expenses SET
      metadata            = jsonb_set(v_meta, ARRAY['item_receipt'], v_item || v_patch),
      item_receipt_status = 'received'
    WHERE id = p_expense_id;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.link_expense_to_new_item(p_expense_id bigint, p_receipt_index integer, p_new_item_id bigint, p_source text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_meta      jsonb;
  v_status    text;
  v_has_array boolean;
  v_item      jsonb;
  v_patch     jsonb;
  v_all_done  boolean;
BEGIN
  IF NOT public.is_receiver() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  IF p_source NOT IN ('inventory', 'catering_store') THEN
    RAISE EXCEPTION 'Invalid source: %', p_source;
  END IF;

  IF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.catering_store_items WHERE id = p_new_item_id;
  ELSE
    PERFORM 1 FROM public.inventory_items WHERE id = p_new_item_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION '% % not found', p_source, p_new_item_id; END IF;

  SELECT metadata, status INTO v_meta, v_status FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Expense % not found', p_expense_id; END IF;
  IF v_status NOT IN ('acknowledged', 'deducted') THEN
    RAISE EXCEPTION 'This expense hasn''t been acknowledged yet -- items are received once it is accepted.'
      USING ERRCODE = 'P0001';
  END IF;

  v_has_array := jsonb_typeof(v_meta->'item_receipts') = 'array';

  IF v_has_array THEN
    v_item := v_meta->'item_receipts'->p_receipt_index;
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item at index % in item_receipts', p_receipt_index;
    END IF;
    IF (v_item->>'resulting_item_id') IS NOT NULL OR (v_item->>'cancel_reason') IS NOT NULL THEN
      RAISE EXCEPTION 'Item at index % already resolved', p_receipt_index;
    END IF;

    v_patch := jsonb_build_object(
      'resulting_item_id', p_new_item_id::text,
      'matched_source',    p_source,
      'qty_received',      v_item->'qty',
      'created_new_item',  true,
      'received_by',       auth.uid()::text,
      'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );

    v_meta := jsonb_set(
      v_meta,
      ARRAY['item_receipts', p_receipt_index::text],
      v_item || v_patch
    );

    SELECT bool_and(
      (el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL
    ) INTO v_all_done
    FROM jsonb_array_elements(v_meta->'item_receipts') AS el;

    UPDATE public.expenses SET
      metadata            = v_meta,
      item_receipt_status = CASE WHEN v_all_done THEN 'received' ELSE 'pending' END
    WHERE id = p_expense_id;
  ELSE
    IF p_receipt_index <> 0 THEN
      RAISE EXCEPTION 'Legacy singular receipt only accepts index 0 (got %)', p_receipt_index;
    END IF;
    v_item := v_meta->'item_receipt';
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item_receipt on expense %', p_expense_id;
    END IF;

    v_patch := jsonb_build_object(
      'resulting_item_id', p_new_item_id::text,
      'matched_source',    p_source,
      'qty_received',      v_item->'qty',
      'created_new_item',  true,
      'received_by',       auth.uid()::text,
      'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );

    UPDATE public.expenses SET
      metadata            = jsonb_set(v_meta, ARRAY['item_receipt'], v_item || v_patch),
      item_receipt_status = 'received'
    WHERE id = p_expense_id;
  END IF;
END;
$function$;

NOTIFY pgrst, 'reload schema';
