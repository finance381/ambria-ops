-- The "this month so far" reference on an Add Expense line needs to match on
-- more than just expense_type_id/expense_sub_type_id once a sub-type has its
-- own extra_fields (e.g. KIT-Purchase's "Purchase Type" select) — two lines
-- against the same sub-type but a different Purchase Type aren't the same
-- reference total. meta is arbitrary per-sub-type jsonb, so there's no fixed
-- column to group by; instead of an aggregated view, expose one row per
-- expense line (type/sub-type/meta/amount/date) and let the client filter by
-- whatever meta keys the current line actually has filled in, and by
-- whatever date range it needs (current month, or a user-picked range when
-- the current month has nothing).
DROP VIEW IF EXISTS public.v_store_req_expense_month_totals;

CREATE OR REPLACE VIEW public.v_store_req_expense_lines_dated AS
SELECT sel.id,
       sel.expense_type_id,
       sel.expense_sub_type_id,
       sel.meta,
       sel.amount_paise,
       sr.date_from AS date
FROM public.store_requisition_expense_lines sel
JOIN public.store_requisition_dept_rows drow ON drow.id = sel.dept_row_id
JOIN public.store_requisitions sr ON sr.id = drow.store_requisition_id;

NOTIFY pgrst, 'reload schema';
