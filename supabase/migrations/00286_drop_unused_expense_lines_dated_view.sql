-- v_store_req_expense_lines_dated (00285) backed the Add Expense "month so
-- far" reference total off this requisition feature's own (brand new, still
-- empty) table. The reference total now pulls from the real company-wide
-- expenses ledger instead, so that view is unused — drop it rather than
-- leave a dead object behind.
DROP VIEW IF EXISTS public.v_store_req_expense_lines_dated;

NOTIFY pgrst, 'reload schema';
