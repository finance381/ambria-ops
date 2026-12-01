-- Other Income had no cancel path at all -- fn_wallet_collect_other_income
-- (00219/00220) never got a matching cancel RPC the way event collections
-- (fn_wallet_collect_cancel, 00051/00160) and extra plates
-- (fn_extra_plate_cancel) already have. Mirrors fn_wallet_collect_cancel's
-- shape closely: admin or the original collector, reason required (min 3
-- chars), only cash ever touched the wallet so only cash reverses it back
-- out (same allow-negative rule as 00160), wallet_transactions marked
-- cancelled the same way.
--
-- The one real difference: a Department+Expense Type tagged collection also
-- posted a credit against that expense type's own ledger via cost_transfers
-- (to_party_type='external', see 00220/00236/00237) -- that needs reversing
-- too, or the expense type stays credited forever after the income itself is
-- cancelled. Reuses fn_reverse_cost_transfer's exact swapped-legs pattern but
-- inlined rather than calling that RPC directly, since it's gated on
-- user_can('finance.cost_transfers') -- a permission an ordinary collector
-- cancelling their own entry has no reason to need.

ALTER TABLE public.other_income_entries
  ADD COLUMN cancelled_by uuid REFERENCES public.profiles(id),
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancelled_reason text;

CREATE OR REPLACE FUNCTION public.fn_wallet_collect_other_income_cancel(p_txn_id uuid, p_reason text)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_orig      public.wallet_transactions%rowtype;
  v_entry     public.other_income_entries%rowtype;
  v_ct        public.cost_transfers%rowtype;
  v_wallet    public.wallets%rowtype;
  v_new_bal   bigint;
  v_rev_tx_id uuid;
  v_new_ct_id bigint;
  v_is_admin  boolean;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason required (min 3 chars)'; END IF;

  SELECT * INTO v_orig FROM public.wallet_transactions WHERE id = p_txn_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found'; END IF;
  IF v_orig.reference_type <> 'other_income' THEN RAISE EXCEPTION 'only other_income txns can be cancelled here'; END IF;
  IF v_orig.status = 'cancelled' THEN RAISE EXCEPTION 'already cancelled'; END IF;
  IF v_orig.cancel_wallet_tx_id IS NOT NULL THEN RAISE EXCEPTION 'already cancelled'; END IF;

  v_is_admin := public.is_admin_user();
  IF NOT (v_is_admin OR v_orig.performed_by = auth.uid()) THEN
    RAISE EXCEPTION 'only admin or the original collector can cancel';
  END IF;

  SELECT * INTO v_entry FROM public.other_income_entries WHERE id = v_orig.reference_id::bigint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'other income entry not found'; END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE id = v_orig.wallet_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

  -- Only cash was ever credited to the wallet (see fn_wallet_collect_other_income) --
  -- only cash reverses it back out, same allow-negative rule 00160 already
  -- applies to event collections (collected cash routinely moves on to a
  -- cashier/manager well before a cancel happens).
  IF v_orig.payment_mode = 'cash' THEN
    v_new_bal := v_wallet.balance_paise - v_orig.amount_paise;
  ELSE
    v_new_bal := v_wallet.balance_paise;
  END IF;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES
    (v_wallet.id, 'debit', v_orig.amount_paise, v_new_bal,
     'Cancel: ' || COALESCE(v_orig.description, 'other income') || ' — ' || p_reason,
     'other_income_cancel', v_orig.id::text, auth.uid(), 'completed')
  RETURNING id INTO v_rev_tx_id;

  IF v_entry.cost_transfer_id IS NOT NULL THEN
    SELECT * INTO v_ct FROM public.cost_transfers WHERE id = v_entry.cost_transfer_id FOR UPDATE;
    IF FOUND AND v_ct.reversed_by_id IS NULL AND v_ct.reversal_of IS NULL THEN
      INSERT INTO public.cost_transfers (
        amount_paise,
        from_party_type, from_expense_type_id, from_expense_sub_type_id, from_event_id, from_vendor_id, from_employee_id,
        to_party_type,   to_expense_type_id,   to_expense_sub_type_id,   to_event_id,   to_vendor_id,   to_employee_id,
        description, reason_note, effective_date, reversal_of, created_by, metadata, batch_id
      ) VALUES (
        v_ct.amount_paise,
        v_ct.to_party_type,   v_ct.to_expense_type_id,   v_ct.to_expense_sub_type_id,   v_ct.to_event_id,   v_ct.to_vendor_id,   v_ct.to_employee_id,
        v_ct.from_party_type, v_ct.from_expense_type_id, v_ct.from_expense_sub_type_id, v_ct.from_event_id, v_ct.from_vendor_id, v_ct.from_employee_id,
        'Reversal of #' || v_ct.id || ' — ' || v_ct.description,
        p_reason,
        CURRENT_DATE,
        v_ct.id,
        auth.uid(),
        jsonb_build_object(
          'from_meta', COALESCE(v_ct.metadata->'to_meta', '{}'::jsonb),
          'to_meta',   COALESCE(v_ct.metadata->'from_meta', '{}'::jsonb)
        ),
        gen_random_uuid()
      ) RETURNING id INTO v_new_ct_id;

      UPDATE public.cost_transfers SET reversed_by_id = v_new_ct_id, reversed_at = now() WHERE id = v_ct.id;
      PERFORM public._post_cost_transfer_ledgers(v_new_ct_id);
    END IF;
  END IF;

  UPDATE public.wallet_transactions
  SET status              = 'cancelled',
      cancel_wallet_tx_id = v_rev_tx_id,
      cancelled_by        = auth.uid(),
      cancelled_at        = now(),
      cancelled_reason    = p_reason
  WHERE id = p_txn_id;

  UPDATE public.other_income_entries
  SET cancelled_by = auth.uid(), cancelled_at = now(), cancelled_reason = p_reason
  WHERE id = v_entry.id;

  RETURN json_build_object(
    'cancel_wallet_tx_id', v_rev_tx_id,
    'new_balance_paise',   v_new_bal
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_wallet_collect_other_income_cancel(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_wallet_collect_other_income_cancel(uuid, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
