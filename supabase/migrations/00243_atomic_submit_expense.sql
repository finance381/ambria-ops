-- Folds ExpenseForm.jsx's main "Insert branch" (expenses insert +
-- expense_allocations insert + wallet_self_debit, three separate client
-- round trips) into one atomic function, the same fix already proven for
-- fn_record_salary_payout (00179) and fn_convert_expense_requisition_to_expense
-- (00177). This is the highest-traffic of all the submission paths and the
-- one actually behind every orphaned-expense recovery so far: #2785/#413/
-- #463/#1159/#2158/#2356 (00170/00172), #4401 (00202), #6190 (00242) --
-- each time the expense row committed fine but a later step (allocations or
-- wallet debit) threw on a separate round trip, leaving a "recorded"
-- expense with no matching debit and no safe way to retry.
--
-- p_expense carries exactly what ExpenseForm.jsx's own `payload` object
-- already is today (ExpenseForm.jsx builds this unchanged, just sends it as
-- one jsonb blob instead of spread insert columns) -- user_id/status are
-- forced here regardless of what's in it. p_allocations carries the same
-- allocRows the client already builds (per-row department/department_id
-- already resolved client-side, same fallback-to-entry-department logic as
-- before) MINUS expense_id (this function assigns that) and MINUS the
-- auto-default remainder row (this function owns that arithmetic
-- exclusively now, so there's only one place it can drift).
CREATE OR REPLACE FUNCTION public.fn_submit_expense(p_expense jsonb, p_allocations jsonb)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_exp_id bigint;
  v_alloc jsonb;
  v_alloc_sum bigint := 0;
  v_amount_paise bigint;
  v_cash_paise bigint;
  v_credit_paise bigint;
  v_wallet_debit_paise bigint;
  v_expense_type_id bigint;
  v_entry_dept_id bigint;
  v_entry_dept_name text;
  v_et_dept_id bigint;
  v_et_sub_dept_id bigint;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;

  v_amount_paise := COALESCE((p_expense->>'amount_paise')::bigint, 0);
  v_cash_paise := COALESCE((p_expense->>'payment_cash_paise')::bigint, 0);
  v_credit_paise := COALESCE((p_expense->>'payment_credit_paise')::bigint, 0);
  v_expense_type_id := NULLIF(p_expense->>'expense_type_id', '')::bigint;

  -- Same department resolution ExpenseForm.jsx already does up front
  -- (expense_type -> its own department_id, or via sub_department_id),
  -- done BEFORE the expense row is inserted so a bad/inactive department
  -- fails loudly here instead of tripping expense_allocations.department's
  -- NOT NULL constraint after the expense already exists -- exactly what
  -- left #2785 and the others orphaned.
  IF v_expense_type_id IS NOT NULL THEN
    SELECT department_id, sub_department_id INTO v_et_dept_id, v_et_sub_dept_id
    FROM public.expense_types WHERE id = v_expense_type_id;

    v_entry_dept_id := v_et_dept_id;
    IF v_entry_dept_id IS NULL AND v_et_sub_dept_id IS NOT NULL THEN
      SELECT department_id INTO v_entry_dept_id FROM public.sub_departments WHERE id = v_et_sub_dept_id;
    END IF;

    IF v_entry_dept_id IS NOT NULL THEN
      SELECT name INTO v_entry_dept_name FROM public.departments WHERE id = v_entry_dept_id;
      IF v_entry_dept_name IS NULL THEN
        RAISE EXCEPTION 'Expense type''s department #% could not be found -- it may be inactive or hidden. Ask an admin to check Categories > Departments before submitting this expense.', v_entry_dept_id
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  INSERT INTO public.expenses (
    user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise,
    payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise,
    payment_credit_mode, due_date, cash_due_date, bank_due_date, description, expense_date, status,
    event_id, extra_event_ids, metadata, vendor_name, travel_from, travel_to, travel_mode, item_receipt_status
  ) VALUES (
    auth.uid(),
    NULLIF(p_expense->>'batch_id', '')::uuid,
    v_expense_type_id,
    NULLIF(p_expense->>'expense_sub_type_id', '')::bigint,
    v_amount_paise,
    COALESCE((p_expense->>'tax_paise')::bigint, 0),
    v_cash_paise,
    v_credit_paise,
    COALESCE((p_expense->>'payment_credit_cash_paise')::bigint, 0),
    COALESCE((p_expense->>'payment_credit_bank_paise')::bigint, 0),
    p_expense->>'payment_credit_mode',
    NULLIF(p_expense->>'due_date', '')::date,
    NULLIF(p_expense->>'cash_due_date', '')::date,
    NULLIF(p_expense->>'bank_due_date', '')::date,
    p_expense->>'description',
    NULLIF(p_expense->>'expense_date', '')::date,
    'recorded',
    NULLIF(p_expense->>'event_id', '')::bigint,
    CASE WHEN p_expense->'extra_event_ids' IS NOT NULL AND jsonb_typeof(p_expense->'extra_event_ids') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_expense->'extra_event_ids'))::bigint[]
      ELSE NULL END,
    p_expense->'metadata',
    p_expense->>'vendor_name',
    p_expense->>'travel_from',
    p_expense->>'travel_to',
    p_expense->>'travel_mode',
    p_expense->>'item_receipt_status'
  )
  RETURNING id INTO v_exp_id;

  FOR v_alloc IN SELECT * FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb))
  LOOP
    INSERT INTO public.expense_allocations (
      expense_id, department, department_id, venue_id, expense_type_id, expense_sub_type_id,
      amount_paise, remarks, event_id, source
    ) VALUES (
      v_exp_id,
      v_alloc->>'department',
      NULLIF(v_alloc->>'department_id', '')::bigint,
      NULLIF(v_alloc->>'venue_id', '')::bigint,
      NULLIF(v_alloc->>'expense_type_id', '')::bigint,
      NULLIF(v_alloc->>'expense_sub_type_id', '')::bigint,
      COALESCE((v_alloc->>'amount_paise')::bigint, 0),
      NULLIF(v_alloc->>'remarks', ''),
      NULLIF(v_alloc->>'event_id', '')::bigint,
      'allocation'
    );
    v_alloc_sum := v_alloc_sum + COALESCE((v_alloc->>'amount_paise')::bigint, 0);
  END LOOP;

  -- Auto-default the unallocated remainder from the entry-level type, same
  -- as ExpenseForm.jsx's own auto_default mechanism -- this function owns
  -- this arithmetic exclusively now (the client no longer sends this row).
  IF v_amount_paise - v_alloc_sum > 0 THEN
    IF v_entry_dept_id IS NULL THEN
      RAISE EXCEPTION 'This expense type has no department configured and % is unallocated -- ask an admin to set one, or allocate the full amount yourself before submitting.', to_char((v_amount_paise - v_alloc_sum) / 100.0, 'FM999999999.00')
        USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.expense_allocations (
      expense_id, department, department_id, venue_id, expense_type_id, expense_sub_type_id,
      amount_paise, remarks, source
    ) VALUES (
      v_exp_id, v_entry_dept_name, v_entry_dept_id, NULL,
      v_expense_type_id, NULLIF(p_expense->>'expense_sub_type_id', '')::bigint,
      v_amount_paise - v_alloc_sum, NULL, 'auto_default'
    );
  END IF;

  -- Wallet only debits the immediate cash portion set as "Cash from Wallet".
  -- Credit portion (base + tax owed to vendor) leaves the wallet later via
  -- pay_vendor. All-cash mode falls back to gross so tax also debits now
  -- (no credit obligation) -- same invariant ExpenseForm.jsx computes
  -- client-side, re-derived here from the same payment-split fields
  -- instead of trusting a client-supplied debit amount.
  v_wallet_debit_paise := CASE WHEN v_credit_paise > 0 THEN v_cash_paise ELSE v_amount_paise END;
  IF v_wallet_debit_paise > 0 THEN
    PERFORM public.wallet_self_debit(
      v_wallet_debit_paise,
      'Expense: ' || left(COALESCE(p_expense->>'description', ''), 50),
      'expense',
      v_exp_id::text
    );
  END IF;

  RETURN v_exp_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_submit_expense(jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_submit_expense(jsonb, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
