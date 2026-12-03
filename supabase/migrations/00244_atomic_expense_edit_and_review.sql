-- Closes the same atomicity gap 00243 fixed for the main submission path,
-- in the five remaining spots that had it: ExpenseForm.jsx's Edit branch,
-- and ExpenseDetail.jsx's acknowledge/flag/deduct/resubmit actions. Every
-- one of these did an `expenses` update as one round trip, then a wallet
-- RPC (wallet_self_debit/credit or wallet_admin_debit/credit) as a
-- separate one -- if the wallet call failed, the status change (and, for
-- Edit, the allocation replace) was already committed, with only a loud
-- user-facing warning as the mitigation ("...balance may be out of sync.
-- Flag for admin correction."). Folding each into one atomic SECURITY
-- DEFINER function (same proven pattern as 00177/00179/00243) means a
-- failed wallet call now rolls back the whole action -- nothing changes
-- at all, instead of changing status/allocations with no matching wallet
-- movement.
--
-- Each function replicates exactly the authorization its own JS call site
-- already gates on client-side (Expenses.jsx/ExpenseDetail.jsx):
--   canEdit/canResubmit:  exp.user_id === profile.id && status IN (...)
--   canReview (acknowledge/flag/deduct): (finance.expenses.approve OR
--     review.dept.approve) && status IN ('recorded','flagged') &&
--     exp.user_id !== profile.id
-- enforced here explicitly since SECURITY DEFINER bypasses RLS. Locking
-- the row FOR UPDATE and checking its live status is a strictly stronger
-- guarantee than the old optimistic `.eq('status', exp.status)` compare-
-- and-swap -- a genuine race now raises a clear error instead of silently
-- no-op'ing, which is the one user-visible behavior change.

-- ═══ Acknowledge ═══
CREATE OR REPLACE FUNCTION public.fn_acknowledge_expense(p_expense_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_row public.expenses%ROWTYPE;
  v_old_status text;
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
  IF NOT (public.user_can('finance.expenses.approve') OR public.user_can('review.dept.approve')) THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF v_row.user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot review your own expense';
  END IF;
  IF v_row.status NOT IN ('recorded', 'flagged') THEN
    RAISE EXCEPTION 'This expense was already changed by someone else -- refresh and try again.';
  END IF;

  v_old_status := v_row.status;

  UPDATE public.expenses
  SET status = 'acknowledged', acknowledged_by = auth.uid(), acknowledged_at = now()
  WHERE id = p_expense_id;

  -- Re-debit only if a flagged expense is being accepted (it was refunded
  -- in full on Send back) -- only the amount actually refunded.
  IF v_old_status = 'flagged' THEN
    PERFORM public.wallet_admin_debit(
      v_row.user_id,
      CASE WHEN COALESCE(v_row.payment_credit_paise, 0) > 0 THEN v_row.payment_cash_paise ELSE v_row.amount_paise END,
      'Accepted: expense #' || p_expense_id || ' after flag',
      'expense',
      p_expense_id::text
    );
  END IF;
END;
$function$;

-- ═══ Flag (send back) ═══
CREATE OR REPLACE FUNCTION public.fn_flag_expense(p_expense_id bigint, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_row public.expenses%ROWTYPE;
  v_old_status text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;

  SELECT * INTO v_row FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;
  IF v_row.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'This expense was deleted';
  END IF;
  IF NOT (public.user_can('finance.expenses.approve') OR public.user_can('review.dept.approve')) THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF v_row.user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot review your own expense';
  END IF;
  IF v_row.status NOT IN ('recorded', 'flagged') THEN
    RAISE EXCEPTION 'This expense was already changed by someone else -- refresh and try again.';
  END IF;

  v_old_status := v_row.status;

  UPDATE public.expenses
  SET status = 'flagged', flag_reason = btrim(p_reason), reviewed_by = auth.uid(), reviewed_at = now()
  WHERE id = p_expense_id;

  -- Refund only when a recorded expense is being flagged for the first
  -- time -- re-flagging an already-flagged one (editing the reason) has
  -- nothing left to refund again.
  IF v_old_status = 'recorded' THEN
    PERFORM public.wallet_admin_credit(
      v_row.user_id,
      CASE WHEN COALESCE(v_row.payment_credit_paise, 0) > 0 THEN v_row.payment_cash_paise ELSE v_row.amount_paise END,
      'Refund: flagged expense #' || p_expense_id,
      'expense_refund',
      p_expense_id::text
    );
  END IF;
END;
$function$;

-- ═══ Deduct ═══
CREATE OR REPLACE FUNCTION public.fn_deduct_expense(p_expense_id bigint, p_reason text, p_deduction_type text, p_deduction_paise bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_row public.expenses%ROWTYPE;
  v_old_status text;
  v_exposure bigint;
  v_keep bigint;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  IF p_deduction_paise IS NULL OR p_deduction_paise <= 0 THEN
    RAISE EXCEPTION 'Enter a valid deduction amount';
  END IF;

  SELECT * INTO v_row FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;
  IF v_row.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'This expense was deleted';
  END IF;
  IF NOT (public.user_can('finance.expenses.approve') OR public.user_can('review.dept.approve')) THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF v_row.user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot review your own expense';
  END IF;
  IF v_row.status NOT IN ('recorded', 'flagged') THEN
    RAISE EXCEPTION 'This expense was already changed by someone else -- refresh and try again.';
  END IF;

  v_old_status := v_row.status;
  v_exposure := CASE WHEN COALESCE(v_row.payment_credit_paise, 0) > 0 THEN v_row.payment_cash_paise ELSE v_row.amount_paise END;

  UPDATE public.expenses
  SET status = 'deducted', flag_reason = btrim(p_reason), deduction_type = NULLIF(btrim(COALESCE(p_deduction_type, '')), ''),
      penalty_paise = p_deduction_paise, penalized_by = auth.uid(), penalized_at = now()
  WHERE id = p_expense_id;

  IF v_old_status = 'flagged' THEN
    -- Send back already refunded the whole amount, so only the allowed
    -- part (exposure minus deduction) goes back out -- same ending
    -- balance as deducting a recorded expense.
    v_keep := v_exposure - p_deduction_paise;
    IF v_keep > 0 THEN
      PERFORM public.wallet_admin_debit(
        v_row.user_id, v_keep,
        'Accepted with deduction: expense #' || p_expense_id || ' — ' || btrim(p_reason),
        'expense', p_expense_id::text
      );
    END IF;
  ELSE
    -- Only part of what they spent is disallowed, so only that part
    -- comes back (deductionPaise is a distinct admin-entered amount, not
    -- the full exposure).
    PERFORM public.wallet_admin_credit(
      v_row.user_id, p_deduction_paise,
      'Deduction credited back: expense #' || p_expense_id || ' — ' || btrim(p_reason),
      'expense_refund', p_expense_id::text
    );
  END IF;
END;
$function$;

-- ═══ Resubmit ═══
CREATE OR REPLACE FUNCTION public.fn_resubmit_expense(p_expense_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_row public.expenses%ROWTYPE;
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
  IF v_row.status <> 'flagged' THEN
    RAISE EXCEPTION 'Resubmit not done -- it is already resubmitted, or not in a state that can be resubmitted right now.';
  END IF;

  UPDATE public.expenses
  SET status = 'recorded', flag_reason = NULL, reviewed_by = NULL, reviewed_at = NULL
  WHERE id = p_expense_id;

  PERFORM public.wallet_self_debit(
    CASE WHEN COALESCE(v_row.payment_credit_paise, 0) > 0 THEN v_row.payment_cash_paise ELSE v_row.amount_paise END,
    'Resubmit: expense #' || p_expense_id,
    'expense',
    p_expense_id::text
  );
END;
$function$;

-- ═══ Edit (ExpenseForm.jsx's Edit branch) ═══
-- p_expense carries exactly ExpenseForm.jsx's own editPayload object (same
-- jsonb-blob convention as fn_submit_expense/00243); p_allocations carries
-- editAllocRows minus expense_id and minus the auto-default remainder row
-- (this function computes that itself, same as 00243).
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
    metadata = p_expense->'metadata',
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

REVOKE ALL ON FUNCTION public.fn_acknowledge_expense(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_acknowledge_expense(bigint) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_flag_expense(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_flag_expense(bigint, text) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_deduct_expense(bigint, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_deduct_expense(bigint, text, text, bigint) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_resubmit_expense(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_resubmit_expense(bigint) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_edit_expense(bigint, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_edit_expense(bigint, jsonb, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
