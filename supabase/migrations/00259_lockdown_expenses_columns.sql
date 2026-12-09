-- Same systemic gap as 00257/00258: blanket column-level UPDATE grant to
-- `authenticated` on every column of `expenses`, while expenses_update's
-- RLS policy only restricts the NEW row's `status` (must stay in
-- ('recorded','flagged') unless the caller holds finance.expenses.approve)
-- and `user_id` (must stay auth.uid()) via WITH CHECK -- every other
-- column, including every money field (amount_paise, payment_cash_paise,
-- payment_credit_paise, tax_paise, penalty_paise), was directly writable
-- by the expense's own owner with zero validation, completely bypassing
-- fn_submit_expense/fn_edit_expense's atomicity and the wallet-debit
-- invariant: an expense could be submitted for one amount (debiting the
-- wallet for real) and then silently rewritten to any other amount with no
-- corresponding wallet movement, no trace, and no way to detect the
-- divergence short of a manual reconciliation.
--
-- Confirmed live: the only legitimate direct client writes to this table
-- anywhere in src are expense_type_id/expense_sub_type_id (admin retype,
-- ExpenseForm.jsx:1899) and extra_event_ids/metadata/item_receipt_status
-- (GVForm.jsx:402,443). Every other field-level edit (amount, payment
-- split, dates, vendor, travel, receipt paths) already goes through
-- fn_edit_expense's jsonb payload; every status transition and its audit
-- columns (acknowledged_at/by, checked_at/by, dept_approved_at/by,
-- reviewed_at/by, penalized_at/by, tally_entered_at/by, deleted_at/by, the
-- *_reason columns) already goes through its own dedicated SECURITY
-- DEFINER RPC, which bypasses grants entirely since it runs as the
-- function owner.
REVOKE UPDATE ON public.expenses FROM authenticated, anon;
GRANT UPDATE (expense_type_id, expense_sub_type_id, extra_event_ids, metadata, item_receipt_status)
  ON public.expenses TO authenticated;

NOTIFY pgrst, 'reload schema';
