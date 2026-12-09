-- issue_money (00253) correctly requires finance.wallet.admin, but never
-- checked that the target wallet isn't the admin's own. A wallet admin
-- could issue_money(self, amount) then immediately confirm_wallet_receive
-- it themselves (that function only checks the row belongs to the caller's
-- own wallet, 00060) -- crediting their own wallet with no second person
-- ever involved. Closing that with a same-shape guard to the existing
-- auth/amount checks; deduct_money is untouched (a wallet admin debiting
-- their own wallet is not a fraud path).
CREATE OR REPLACE FUNCTION public.issue_money(p_user_id uuid, p_amount_paise bigint, p_description text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_wallet_id uuid;
  v_current_balance bigint;
  v_txn_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('finance.wallet.admin') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'Amount must be positive';
  END IF;
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot issue money to your own wallet';
  END IF;

  INSERT INTO wallets (user_id, balance_paise) VALUES (p_user_id, 0)
    ON CONFLICT (user_id) DO NOTHING;
  SELECT id, balance_paise INTO v_wallet_id, v_current_balance
    FROM wallets WHERE user_id = p_user_id;
  IF v_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Wallet not found';
  END IF;
  -- Do NOT touch balance. Pending row shows in recipient's "Receive" list.
  -- balance_after_paise records the CURRENT balance since nothing was applied yet.
  INSERT INTO wallet_transactions (
    wallet_id, type, amount_paise, balance_after_paise,
    description, performed_by, reference_type, status
  )
  VALUES (
    v_wallet_id, 'credit', p_amount_paise, v_current_balance,
    p_description, auth.uid(), NULL, 'pending'
  )
  RETURNING id INTO v_txn_id;

  RETURN v_txn_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
