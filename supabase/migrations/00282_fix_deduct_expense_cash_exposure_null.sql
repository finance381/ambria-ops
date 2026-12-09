-- fn_deduct_expense's exposure cap (00277) reads v_row.payment_cash_paise
-- without COALESCE. If that column is ever NULL on a row with
-- payment_credit_paise > 0, `p_deduction_paise > v_exposure` evaluates to
-- NULL (not TRUE) and the IF is skipped -- silently reopening the uncapped
-- windfall-credit bug 00277 was written to close, instead of raising the
-- expected error. Every current write path (fn_submit_expense/fn_edit_expense)
-- defaults payment_cash_paise to 0, and 00259 now revokes direct client
-- writes to it, so this is defense against a stale/legacy row, not a known
-- live gap -- cheap enough to close either way.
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
  v_exposure := CASE WHEN COALESCE(v_row.payment_credit_paise, 0) > 0 THEN COALESCE(v_row.payment_cash_paise, 0) ELSE v_row.amount_paise END;

  IF p_deduction_paise > v_exposure THEN
    RAISE EXCEPTION 'Deduction cannot exceed the amount actually paid in cash (%).', to_char(v_exposure / 100.0, 'FM999999999990.00');
  END IF;

  UPDATE public.expenses
  SET status = 'deducted', flag_reason = btrim(p_reason), deduction_type = NULLIF(btrim(COALESCE(p_deduction_type, '')), ''),
      penalty_paise = p_deduction_paise, penalized_by = auth.uid(), penalized_at = now()
  WHERE id = p_expense_id;

  IF v_old_status = 'flagged' THEN
    v_keep := v_exposure - p_deduction_paise;
    IF v_keep > 0 THEN
      PERFORM public.wallet_admin_debit(
        v_row.user_id, v_keep::integer,
        'Accepted with deduction: expense #' || p_expense_id || ' — ' || btrim(p_reason),
        'expense', p_expense_id::text
      );
    END IF;
  ELSE
    PERFORM public.wallet_admin_credit(
      v_row.user_id, p_deduction_paise,
      'Deduction credited back: expense #' || p_expense_id || ' — ' || btrim(p_reason),
      'expense_refund', p_expense_id::text
    );
  END IF;
END;
$function$;
