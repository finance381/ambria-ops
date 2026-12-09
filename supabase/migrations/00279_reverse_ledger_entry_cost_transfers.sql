-- pay_vendor (00269) links each vendor-deduction credit to a bill to one or
-- more cost_transfers rows (moving the deducted amount from the expense's
-- cost center to the vendor's), tagged with
-- metadata->>'vendor_deduction_ledger_id' = the vendor_deduction
-- ledger_entries row's own id. reverse_ledger_entry (00256) can reverse that
-- same ledger_entries row (undoing the deduction on the vendor's ledger),
-- but never touched the linked cost_transfers rows -- the expense's cost
-- center was left thinking it had transferred money to the vendor for a
-- deduction that no longer exists on the vendor side. One-sided: the
-- vendor's books net back to zero, the expense's cost center doesn't.
--
-- Fixed by reversing every still-live (reversed_by_id IS NULL) linked
-- cost_transfers row the same way fn_reverse_cost_transfer (00036) already
-- does -- same insert-the-inverse-leg-and-mark-reversed shape, replicated
-- inline rather than calling that function directly so this doesn't pick up
-- its own separate finance.cost_transfers permission check: reverse_ledger_
-- entry's own admin.dashboard gate above is already the authority boundary
-- for this specific action chain, and a caller who passed that shouldn't
-- hit a second, narrower permission wall for the side-effect half of the
-- same operation.
CREATE OR REPLACE FUNCTION public.reverse_ledger_entry(p_entry_id bigint, p_reason text DEFAULT NULL::text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor  uuid := auth.uid();
  v_orig   public.ledger_entries%ROWTYPE;
  v_new_id bigint;
  v_ct     public.cost_transfers%ROWTYPE;
  v_ct_new_id bigint;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'reverse_ledger_entry: not authenticated';
  END IF;

  IF NOT public.user_can('admin.dashboard') THEN
    RAISE EXCEPTION 'reverse_ledger_entry: admin permission required';
  END IF;

  SELECT * INTO v_orig FROM public.ledger_entries WHERE id = p_entry_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reverse_ledger_entry: entry % not found', p_entry_id;
  END IF;
  IF v_orig.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'reverse_ledger_entry: entry % is soft-deleted', p_entry_id;
  END IF;
  IF v_orig.ref_type = 'correction' OR v_orig.metadata->>'kind' = 'correction' THEN
    RAISE EXCEPTION 'reverse_ledger_entry: entry % is itself a correction, cannot be reversed', p_entry_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ledger_entries c
    WHERE c.metadata->>'kind' = 'correction'
      AND (c.metadata->>'reverses')::bigint = p_entry_id
      AND c.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'reverse_ledger_entry: entry % has already been reversed', p_entry_id;
  END IF;

  INSERT INTO public.ledger_entries
    (ledger_type, party_id, entry_date, ref_type, ref_id, description,
     debit_paise, credit_paise, created_by, metadata)
  VALUES
    (v_orig.ledger_type, v_orig.party_id, CURRENT_DATE,
     'correction', gen_random_uuid()::text,
     'Reversal of #' || v_orig.id || COALESCE(': ' || p_reason, ''),
     v_orig.credit_paise, v_orig.debit_paise, v_actor,
     jsonb_build_object('kind','correction','reverses',v_orig.id)
       || jsonb_strip_nulls(jsonb_build_object('mode', v_orig.metadata->>'mode')))
  RETURNING id INTO v_new_id;

  IF v_orig.debit_paise > 0 AND v_orig.created_by IS NOT NULL AND v_orig.metadata->>'mode' = 'cash' AND (
       v_orig.ref_type = 'vendor_payment'
       OR v_orig.ref_type = 'salary_payment'
     ) THEN
    PERFORM public.wallet_admin_credit(
      p_user_id      := v_orig.created_by,
      p_amount_paise := v_orig.debit_paise,
      p_description  := 'Reversal of #' || v_orig.id || COALESCE(': ' || p_reason, ''),
      p_ref_type     := 'ledger_reversal',
      p_ref_id       := v_new_id::text
    );
  END IF;

  IF v_orig.ref_type = 'vendor_deduction' THEN
    FOR v_ct IN
      SELECT * FROM public.cost_transfers
      WHERE metadata->>'vendor_deduction_ledger_id' = p_entry_id::text
        AND reversed_by_id IS NULL
        AND reversal_of IS NULL
      FOR UPDATE
    LOOP
      INSERT INTO public.cost_transfers (
        amount_paise,
        from_party_type, from_expense_type_id, from_expense_sub_type_id, from_event_id, from_vendor_id, from_employee_id,
        to_party_type,   to_expense_type_id,   to_expense_sub_type_id,   to_event_id,   to_vendor_id,   to_employee_id,
        description, reason_note, effective_date, reversal_of, created_by,
        metadata, batch_id
      ) VALUES (
        v_ct.amount_paise,
        v_ct.to_party_type,   v_ct.to_expense_type_id,   v_ct.to_expense_sub_type_id,   v_ct.to_event_id,   v_ct.to_vendor_id,   v_ct.to_employee_id,
        v_ct.from_party_type, v_ct.from_expense_type_id, v_ct.from_expense_sub_type_id, v_ct.from_event_id, v_ct.from_vendor_id, v_ct.from_employee_id,
        'Reversal of #' || v_ct.id || ' — ' || v_ct.description,
        'Reversed alongside ledger entry #' || p_entry_id || COALESCE(': ' || p_reason, ''),
        CURRENT_DATE,
        v_ct.id,
        v_actor,
        jsonb_build_object(
          'from_meta', COALESCE(v_ct.metadata->'to_meta', '{}'::jsonb),
          'to_meta',   COALESCE(v_ct.metadata->'from_meta', '{}'::jsonb)
        ),
        gen_random_uuid()
      ) RETURNING id INTO v_ct_new_id;

      UPDATE public.cost_transfers SET reversed_by_id = v_ct_new_id, reversed_at = now() WHERE id = v_ct.id;

      PERFORM public._post_cost_transfer_ledgers(v_ct_new_id);
    END LOOP;
  END IF;

  RETURN v_new_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
