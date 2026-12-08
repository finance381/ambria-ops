-- Folds Purchase.jsx's confirmReturn flow (status flip -> wallet_admin_credit
-- RPC -> reversal expense insert -> reversal allocations insert -> requisition
-- unlink -- five separate network round trips, no shared transaction) into
-- one atomic, permission-checked function. Fixes two separate bugs found
-- auditing this flow as part of locking down the wallet primitives:
--
-- 1. wallet_admin_credit was called directly from the client
--    (Purchase.jsx:529) with zero server-side permission check -- the
--    isAdmin gate at Purchase.jsx:104 only controls whether the "Confirm
--    Return" button renders. Any authenticated user could call
--    `supabase.rpc('wallet_admin_credit', {p_user_id: <self>, p_amount_paise:
--    <anything>, ...})` directly and mint themselves money, same "open mint"
--    shape as the issue_money/deduct_money hole closed in 00253. This function
--    adds the permission check (procurement.purchase_orders, same key the
--    client already gates the button on) and is the only intended entry
--    point now -- 00263 revokes direct EXECUTE on wallet_admin_credit itself.
-- 2. The flow had no shared transaction: if the wallet credit succeeded but
--    the reversal-expense insert then failed, the PO item was already stuck
--    at status='returned' (a retry says "already confirmed"), so the wallet
--    got credited for real with no reversal expense ever recorded -- the
--    same orphan shape as the expense-submission bug fixed in 00243, just on
--    a different entry point. Folding everything into one function means any
--    failure anywhere rolls back the whole return, including the status
--    flip, so it's always safe to just retry.
--
-- The status-guarded UPDATE (... WHERE status = 'pending_return') is kept
-- exactly as it was client-side: it's what made double-submission safe
-- before (a second run updates zero rows and stops), and still is here.
CREATE OR REPLACE FUNCTION public.record_po_return(p_po_item_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.purchase_order_items%ROWTYPE;
  v_orig_exp record;
  v_rev_exp_id integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT public.user_can('procurement.purchase_orders') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  UPDATE public.purchase_order_items
  SET status = 'returned'
  WHERE id = p_po_item_id AND status = 'pending_return'
  RETURNING * INTO v_item;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Return not confirmed -- it is already confirmed, or the item is not pending return';
  END IF;

  IF v_item.actual_cost_paise > 0 AND v_item.purchased_by IS NOT NULL THEN
    PERFORM public.wallet_admin_credit(
      p_user_id := v_item.purchased_by,
      p_amount_paise := v_item.actual_cost_paise,
      p_description := 'PO Return: ' || initcap(v_item.item_name),
      p_ref_type := 'po_return',
      p_ref_id := v_item.id::text
    );
  END IF;

  IF v_item.expense_id IS NOT NULL THEN
    SELECT id, expense_type_id, expense_sub_type_id, category_id, batch_id, receipt_path
      INTO v_orig_exp
      FROM public.expenses
      WHERE id = v_item.expense_id;

    IF FOUND THEN
      INSERT INTO public.expenses
        (user_id, expense_type_id, expense_sub_type_id, category_id, amount_paise,
         deduction_type, description, expense_date, status, receipt_path, batch_id)
      VALUES
        (v_item.purchased_by, v_orig_exp.expense_type_id, v_orig_exp.expense_sub_type_id,
         v_orig_exp.category_id, -v_item.actual_cost_paise, 'return',
         'PO Return: ' || initcap(v_item.item_name) || ' | reversal of expense #' || v_orig_exp.id,
         CURRENT_DATE, 'recorded', v_orig_exp.receipt_path, v_orig_exp.batch_id)
      RETURNING id INTO v_rev_exp_id;

      INSERT INTO public.expense_allocations (expense_id, department, department_id, venue_id, amount_paise)
      SELECT v_rev_exp_id, department, department_id, venue_id, -amount_paise
      FROM public.expense_allocations
      WHERE expense_id = v_orig_exp.id;
    END IF;
  END IF;

  UPDATE public.requisition_items SET po_item_id = NULL WHERE po_item_id = p_po_item_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_po_return(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_po_return(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
