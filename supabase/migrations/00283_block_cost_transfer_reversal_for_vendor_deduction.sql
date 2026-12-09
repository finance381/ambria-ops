-- reverse_ledger_entry (00279) now reverses a vendor-deduction's linked
-- cost_transfers row as part of reversing the event_ledger entry itself --
-- but fn_reverse_cost_transfer (00036), the OTHER entry point onto the same
-- cost_transfers row (Cost Transfers tab, CostTransfers.jsx), has no
-- awareness of that link at all. Reversing such a row from there instead of
-- from Vendor Ledger would credit the expense's cost center back without
-- ever touching the vendor ledger's own deduction row -- permanently
-- desyncing the two books with no warning.
--
-- Rather than duplicate the pairing logic in a second place (where it could
-- drift from reverse_ledger_entry's own), block the direct path outright and
-- point at the one that already keeps both sides in sync.
CREATE OR REPLACE FUNCTION public.fn_reverse_cost_transfer(p_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_src public.cost_transfers%ROWTYPE;
  v_new_id bigint;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth required' USING errcode = '28000'; END IF;

  IF NOT public.user_can('finance.cost_transfers') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT * INTO v_src FROM public.cost_transfers WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'transfer not found' USING errcode = 'P0002'; END IF;
  IF v_src.reversal_of IS NOT NULL THEN RAISE EXCEPTION 'cannot reverse a reversal transfer' USING errcode = '22000'; END IF;
  IF v_src.reversed_by_id IS NOT NULL THEN RAISE EXCEPTION 'transfer already reversed' USING errcode = '22000'; END IF;
  IF v_src.metadata->>'vendor_deduction_ledger_id' IS NOT NULL THEN
    RAISE EXCEPTION 'This transfer is linked to a vendor deduction -- reverse it from Vendor Ledger instead, so both sides stay in sync' USING errcode = '22000';
  END IF;

  INSERT INTO public.cost_transfers (
    amount_paise,
    from_party_type, from_expense_type_id, from_expense_sub_type_id, from_event_id, from_vendor_id, from_employee_id,
    to_party_type,   to_expense_type_id,   to_expense_sub_type_id,   to_event_id,   to_vendor_id,   to_employee_id,
    description, reason_note, effective_date, reversal_of, created_by,
    metadata, batch_id
  ) VALUES (
    v_src.amount_paise,
    v_src.to_party_type,   v_src.to_expense_type_id,   v_src.to_expense_sub_type_id,   v_src.to_event_id,   v_src.to_vendor_id,   v_src.to_employee_id,
    v_src.from_party_type, v_src.from_expense_type_id, v_src.from_expense_sub_type_id, v_src.from_event_id, v_src.from_vendor_id, v_src.from_employee_id,
    'Reversal of #' || v_src.id || ' — ' || v_src.description,
    v_src.reason_note,
    CURRENT_DATE,
    p_id,
    v_uid,
    jsonb_build_object(
      'from_meta', COALESCE(v_src.metadata->'to_meta', '{}'::jsonb),
      'to_meta',   COALESCE(v_src.metadata->'from_meta', '{}'::jsonb)
    ),
    gen_random_uuid()
  ) RETURNING id INTO v_new_id;

  UPDATE public.cost_transfers SET reversed_by_id = v_new_id, reversed_at = now() WHERE id = p_id;

  PERFORM public._post_cost_transfer_ledgers(v_new_id);
  RETURN v_new_id;
END;
$function$;
