-- Expense #6190 (Lalit Joshi, FRN-Furniture Salary, "Sushil", amount_paise
-- 300000, fully cash: payment_cash_paise=300000, payment_credit_paise=0)
-- never got a wallet_transactions row -- same orphaned-expense failure mode
-- as #2785/#413/#463/#1159/#2158/#2356/#4401 (migrations 00170/00172/00202):
-- the expenses row inserted fine (status='recorded') but the wallet_self_debit
-- call that follows it in the same submit request must have thrown, leaving
-- the expense looking normal with no matching debit ever posted. Confirmed
-- live: every sibling expense in this same rapid-fire submission batch
-- (#6182-#6202, same day, seconds apart) has its own completed
-- wallet_transactions row except this one.
--
-- wallet_self_debit() can't be called here (keys off auth.uid()), so this
-- replicates its body directly against Lalit Joshi's own wallet.
DO $$
DECLARE
  v_user_id uuid := '7bfb4551-aa0d-4672-a048-dc100b4eb161';
  v_wallet public.wallets%ROWTYPE;
BEGIN
  IF EXISTS (SELECT 1 FROM public.wallet_transactions WHERE reference_type = 'expense' AND reference_id = '6190') THEN
    RETURN;
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for user %', v_user_id;
  END IF;

  UPDATE public.wallets SET balance_paise = balance_paise - 300000 WHERE id = v_wallet.id;

  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES
    (v_wallet.id, 'debit', 300000, v_wallet.balance_paise - 300000,
     'Expense: Sushil', 'expense', '6190', v_user_id, 'completed');
END $$;
