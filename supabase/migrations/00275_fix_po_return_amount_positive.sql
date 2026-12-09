-- record_po_return (00262) inserted -v_item.actual_cost_paise into
-- expenses.amount_paise for the reversal row -- but that column has carried
-- CHECK (amount_paise > 0) since 00005, never dropped. Every return whose
-- item has an expense_id (the normal case -- it only lacks one if the
-- purchase itself somehow never created one) violated the constraint on
-- that INSERT, and since the whole function is one implicit transaction,
-- the violation rolled back everything in it -- including the earlier
-- status flip to 'returned'. Confirmed from the schema alone, no live
-- query needed: every PO return with an expense_id has been failing
-- outright, leaving the item stuck in Pending Return with no wallet credit
-- ever posted.
--
-- Fix: store the reversal row's own amount_paise as the positive magnitude
-- (satisfies the constraint, and reads correctly if anyone opens that one
-- row -- "PO Return: X" showing a negative rupee amount would look broken
-- on its own). The actual netting against the original purchase's
-- department/vendor spend happens through expense_allocations, not this
-- column -- expense_allocations.amount_paise carries no such constraint,
-- so the existing negative allocation rows (unchanged below) already net
-- the reversal to zero wherever allocations are summed (e.g. vendor dues).
--
-- Flagging, not fixing here: AllExpenses.jsx:273 sums expenses.amount_paise
-- directly for its own "Total" figure, with no filter on deduction_type --
-- that positive reversal row will now add to that total instead of
-- subtracting from it. Separate question from the blocking bug above;
-- needs a decision on how a return-type row should read in that specific
-- total before touching it.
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
         v_orig_exp.category_id, v_item.actual_cost_paise, 'return',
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
