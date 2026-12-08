-- Confirmed live: wallet_admin_debit has exactly one overload,
-- (uuid, integer, text, text, text), granted only to postgres/service_role
-- (00263's revoke is correct and not the issue). fn_acknowledge_expense and
-- fn_deduct_expense (00244) both call it passing a bigint variable
-- (payment_cash_paise/amount_paise, v_keep) -- Postgres has no implicit
-- bigint-to-integer cast for function argument resolution, so both calls
-- have always failed with "function wallet_admin_debit(uuid, bigint, text,
-- text, text) does not exist":
--   - fn_acknowledge_expense: re-debit when accepting a previously-flagged
--     expense (line ~65).
--   - fn_deduct_expense: debit of the kept amount when deducting a
--     previously-flagged expense down to v_keep > 0 (line ~180).
-- The 'recorded'-status deduct path is unaffected (it only calls
-- wallet_admin_credit, already bigint, matching the live signature).
--
-- Fixed by an explicit ::integer cast at both call sites, matching the
-- function's real live signature. Postgres raises a loud "integer out of
-- range" on overflow rather than silently truncating, so this is safe for
-- any amount under ~21.4 million rupees (2^31-1 paise) -- comfortably above
-- any real expense amount. Everything else in both functions is unchanged
-- from 00244.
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
      (CASE WHEN COALESCE(v_row.payment_credit_paise, 0) > 0 THEN v_row.payment_cash_paise ELSE v_row.amount_paise END)::integer,
      'Accepted: expense #' || p_expense_id || ' after flag',
      'expense',
      p_expense_id::text
    );
  END IF;
END;
$function$;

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
        v_row.user_id, v_keep::integer,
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
