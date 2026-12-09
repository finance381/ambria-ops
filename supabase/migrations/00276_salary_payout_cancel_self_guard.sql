-- fn_cancel_salary_payout_batch (00266) only checked _salary_payout_caller_ok()
-- -- the same generic "can view/run salary payouts" permission a batch's own
-- creator already has, with no check that the canceller isn't the person who
-- created (and was debited for) the batch. Confirmed from the schema alone:
-- the wallet credit on cancel goes to v_batch.created_by, so the same person
-- who runs payroll could create a batch and immediately cancel it, crediting
-- their own wallet back -- a self-service loop with no second person
-- involved, same shape as the self-issue hole closed in 00270 and the
-- "cannot review your own expense" guards on fn_acknowledge_expense/
-- fn_deduct_expense (00244). Mirrors those: unconditional, no admin bypass.
CREATE OR REPLACE FUNCTION public.fn_cancel_salary_payout_batch(p_batch_id bigint, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_batch public.salary_payout_batches%ROWTYPE;
BEGIN
  IF NOT public._salary_payout_caller_ok() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;

  SELECT * INTO v_batch FROM public.salary_payout_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout batch not found';
  END IF;
  IF v_batch.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'This batch was already cancelled';
  END IF;
  IF v_batch.created_by = auth.uid() THEN
    RAISE EXCEPTION 'You cannot cancel your own payout batch -- ask another admin/finance user to do it';
  END IF;

  UPDATE public.salary_payout_batches
  SET cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = btrim(p_reason)
  WHERE id = p_batch_id;

  IF v_batch.total_cash_paise > 0 THEN
    PERFORM public.wallet_admin_credit(
      p_user_id := v_batch.created_by,
      p_amount_paise := v_batch.total_cash_paise,
      p_description := 'Salary payout batch #' || p_batch_id || ' cancelled: ' || btrim(p_reason),
      p_ref_type := 'salary_payout_cancel',
      p_ref_id := p_batch_id::text
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_cancel_salary_payout_batch(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_cancel_salary_payout_batch(bigint, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
