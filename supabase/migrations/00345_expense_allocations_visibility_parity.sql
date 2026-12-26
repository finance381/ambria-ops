-- ea_select (expense_allocations) only bypassed per-row checks via
-- fn_is_admin_only() (role = 'admin' STRICTLY -- excludes 'auditor'), a
-- department_id match against the viewer's own department_ids, or an
-- explicit auditor_scopes link to the expense's owner.
--
-- expenses_select (the parent expenses row) has a much wider permission-based
-- bypass (admin.dashboard, finance.ledgers.vendor/salary/expense/gv,
-- finance.gv, finance.payments, finance.expenses.approve). Any auditor-role
-- account holding one of those but with no auditor_scopes row for a given
-- expense's owner (and no department match) could see the parent expense but
-- not its own allocation row -- which carries the department/category split
-- WalletManager (and other screens) render. Net effect: the expense looked
-- like it had silently vanished for that viewer, while its owner (and anyone
-- with an explicit auditor_scopes link) saw it fine.
--
-- Fix: give ea_select the exact same permission-based bypass surface as
-- expenses_select, so anyone who can see an expense can also see its own
-- allocation breakdown. Existing conditions (fn_is_admin_only(), department
-- match, the fn_can_view_user+scope EXISTS, and the
-- finance.expenses.approve+scope clause) are kept as-is, only the missing
-- permission-based ORs are added.

ALTER POLICY ea_select ON public.expense_allocations
  USING (
    (SELECT fn_is_admin_only())
    OR (SELECT user_can('admin.dashboard'::text))
    OR (SELECT user_can('finance.ledgers.vendor'::text))
    OR (SELECT user_can('finance.ledgers.salary'::text))
    OR (SELECT user_can('finance.ledgers.expense'::text))
    OR (SELECT user_can('finance.ledgers.gv'::text))
    OR (SELECT user_can('finance.gv'::text))
    OR (SELECT user_can('finance.payments'::text))
    OR department_id = ANY ((SELECT current_user_dept_ids())::bigint[])
    OR (
      EXISTS (
        SELECT 1 FROM public.expenses e
        WHERE e.id = expense_allocations.expense_id
          AND (e.user_id = (SELECT auth.uid()) OR fn_can_view_user(e.user_id))
      )
      AND fn_expense_scope_visible((expense_id)::bigint)
    )
    OR ((SELECT user_can('finance.expenses.approve'::text)) AND fn_expense_scope_visible((expense_id)::bigint))
  );
