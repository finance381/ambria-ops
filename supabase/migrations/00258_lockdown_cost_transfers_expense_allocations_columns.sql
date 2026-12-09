-- Same systemic gap as 00257 (wallet_transactions): blanket column-level
-- write grants to `authenticated`/`anon` on every column, confirmed live,
-- regardless of each table's RLS row-level intent.
--
-- cost_transfers: confirmed zero legitimate client INSERT/UPDATE/DELETE
-- anywhere in src -- every write goes through a SECURITY DEFINER RPC
-- (fn_wallet_collect_restro/_other_income and their cancels,
-- fn_reverse_cost_transfer, etc.), which bypasses grants entirely since it
-- runs as the function owner. The client only ever SELECTs this table
-- (CostTransfers.jsx:332). Revoking all direct write access outright.
REVOKE INSERT, UPDATE, DELETE ON public.cost_transfers FROM authenticated, anon;

-- expense_allocations: confirmed zero legitimate client UPDATE anywhere in
-- src (only .select/.insert/.delete are used -- ExpenseForm.jsx deletes and
-- Purchase.jsx inserts reversal rows directly, but nothing ever updates a
-- row in place). Despite that, ea_update's RLS policy permits a user to
-- update their own expense's allocation rows with no column restriction at
-- all -- combined with the blanket grant, any user could directly rewrite
-- their own allocation's amount_paise/department_id/expense_type_id/
-- venue_id, bypassing fn_submit_expense/fn_edit_expense's validation and
-- the server-truth invariant entirely. Revoking UPDATE outright.
REVOKE UPDATE ON public.expense_allocations FROM authenticated, anon;

NOTIFY pgrst, 'reload schema';
