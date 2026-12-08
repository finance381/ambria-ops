-- fn_record_salary_payout (00097/00179) had no counterpart to reverse a
-- batch -- a bad payout (wrong employee, wrong amount, fat-fingered date)
-- had no safe way to undo itself; fixing it required a hand-written
-- recovery migration, the exact pattern this whole remediation pass has
-- been closing off everywhere else (00170 and onward).
--
-- Adds the missing cancelled_at/cancelled_by/cancel_reason columns (same
-- shape as every other cancellable money-moving row in this schema --
-- wallet_transactions, extra_plate_collections/issues, cost_transfers) and
-- a reversal RPC: credits back exactly the cash that was debited at
-- creation (wallet_self_debit only ever moved total_cash_paise -- bank
-- amounts are record-only, per SalaryPayouts.jsx's own note, and never
-- touched the wallet), to the ORIGINAL creator specifically (not the
-- canceller -- an admin cancelling someone else's batch must not credit
-- their own wallet), via wallet_admin_credit since the canceller and the
-- original debitor may be different people. The batch row itself is kept,
-- never deleted, same "never delete, mark + reverse" convention as
-- cost_transfers -- so payout history stays auditable.
--
-- No client UI wired yet -- SalaryPayouts.jsx's "Recent payouts" list is
-- flattened per-employee today with no batch grouping or cancel action at
-- all, so adding one is a separate, larger UI change. This closes the
-- backend gap so a bad batch can be fixed with one safe RPC call instead
-- of a hand-rolled migration in the meantime.
ALTER TABLE public.salary_payout_batches
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS cancel_reason text;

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
