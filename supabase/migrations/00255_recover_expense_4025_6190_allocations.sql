-- Two more orphans from the same non-atomic-submission bug class as
-- #2785/#413/#463/#1159/#2158/#2356/#4401/#6190 (migrations 00170/00172/
-- 00202/00242), found via a reconciliation audit (expense_allocations
-- should always sum to the parent expense's amount_paise -- these two never
-- did):
--
-- #4025 (Amar Kumar, "Bathroom safai ke liyea tajab aaya godawn", cash
-- 60000, type 47 "ADD", its own expense_sub_type_id 140, department_id 16
-- "Decor") never got EITHER its allocation or its wallet debit --
-- confirmed live: zero wallet_transactions rows reference it at all, unlike
-- #6190 which at least had its debit recovered in 00242. (expense_sub_type_id
-- is the expense's own classification column, confirmed live against
-- `expenses` directly -- NOT expense_types.sub_department_id, which is a
-- different department-hierarchy id and caused this migration's first
-- attempt to fail a FK check.)
--
-- #6190 (Lalit Joshi, "Sushil", cash 300000, type 44 "FRN-Furniture (ADD)",
-- its own expense_sub_type_id 174, department_id 16 "Decor") had its wallet
-- debit recovered in 00242 but never got its allocation -- the department
-- ledger has carried zero cost for it since.
INSERT INTO public.expense_allocations
  (expense_id, department, department_id, venue_id, expense_type_id, expense_sub_type_id, amount_paise, remarks, source)
SELECT 4025, 'Decor', 16, NULL, 47, 140, 60000, NULL, 'auto_default'
WHERE NOT EXISTS (SELECT 1 FROM public.expense_allocations WHERE expense_id = 4025);

INSERT INTO public.expense_allocations
  (expense_id, department, department_id, venue_id, expense_type_id, expense_sub_type_id, amount_paise, remarks, source)
SELECT 6190, 'Decor', 16, NULL, 44, 174, 300000, NULL, 'auto_default'
WHERE NOT EXISTS (SELECT 1 FROM public.expense_allocations WHERE expense_id = 6190);

-- #4025's wallet debit never ran either (same failed submission). Can't call
-- wallet_self_debit() here since it keys off auth.uid() -- replicating its
-- body exactly, targeting the expense's actual owner
-- (7fafae19-f7e1-4ab8-8db3-9d47e50f859b) explicitly instead.
DO $$
DECLARE
  v_user_id uuid := '7fafae19-f7e1-4ab8-8db3-9d47e50f859b';
  v_wallet public.wallets%ROWTYPE;
BEGIN
  IF EXISTS (SELECT 1 FROM public.wallet_transactions WHERE reference_type = 'expense' AND reference_id = '4025') THEN
    RETURN;
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for user %', v_user_id;
  END IF;

  UPDATE public.wallets SET balance_paise = balance_paise - 60000 WHERE id = v_wallet.id;

  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES
    (v_wallet.id, 'debit', 60000, v_wallet.balance_paise - 60000,
     'Expense: Bathroom safai ke liyea tajab aaya godawn', 'expense', '4025', v_user_id, 'completed');
END $$;
