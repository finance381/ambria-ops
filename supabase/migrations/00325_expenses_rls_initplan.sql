-- All Expenses was slow to load for finance/admin users. Not the query: the
-- RLS on expenses and expense_allocations ran its permission checks once PER
-- ROW. user_can('...') / fn_is_admin_only() / current_user_dept_ids() /
-- auth.uid() give the same answer for every row of one request, but written
-- bare in a policy Postgres calls them again for each row -- and the list's
-- total pulls every matching expense (8,600+), each allocation of which runs
-- ea_select too. Worse, expenses_select put the per-row
-- fn_can_view_user(user_id) AND fn_expense_scope_visible(id) pair BEFORE the
-- user_can checks, so an admin paid for both on every row before reaching the
-- check that lets them see everything anyway.
--
-- Same rules, same result for every user -- only:
--   1) each row-independent call is wrapped in (SELECT ...), which Postgres
--      runs ONCE per query (an InitPlan) instead of once per row;
--   2) the cheap all-rows checks come first, the per-row functions last.
-- ALTER POLICY keeps each policy's name, command and roles as they are.

ALTER POLICY expenses_select ON public.expenses
  USING (
    (SELECT user_can('admin.dashboard'::text))
    OR (SELECT user_can('finance.ledgers.vendor'::text))
    OR (SELECT user_can('finance.ledgers.salary'::text))
    OR (SELECT user_can('finance.ledgers.expense'::text))
    OR (SELECT user_can('finance.ledgers.gv'::text))
    OR (SELECT user_can('finance.gv'::text))
    OR (SELECT user_can('finance.payments'::text))
    OR user_id = (SELECT auth.uid())
    OR ((SELECT user_can('finance.expenses.approve'::text)) AND fn_expense_scope_visible((id)::bigint))
    OR (fn_can_view_user(user_id) AND fn_expense_scope_visible((id)::bigint))
  );

ALTER POLICY ea_select ON public.expense_allocations
  USING (
    (SELECT fn_is_admin_only())
    OR department_id = ANY ((SELECT current_user_dept_ids())::bigint[])
    OR (
      EXISTS (
        SELECT 1 FROM public.expenses e
        WHERE e.id = expense_allocations.expense_id
          AND (e.user_id = (SELECT auth.uid()) OR fn_can_view_user(e.user_id))
      )
      AND fn_expense_scope_visible((expense_id)::bigint)
    )
  );
