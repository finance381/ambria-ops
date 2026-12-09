-- reverse_ledger_entry was untracked (live-only) until now. Three real bugs
-- found by audit, one with confirmed live evidence:
--
-- 1. No guard against reversing the same entry twice, and no guard against
--    reversing a 'correction' row itself. Confirmed live: ledger_entries
--    #786 (an expense's credit-portion entry, debit_paise=0) has TWO
--    'correction' rows against it (#2150, #2151) -- a double-click or two
--    admins, nothing stopped either. This specific pair didn't move any
--    money (the wallet-credit branch below only fires when debit_paise > 0,
--    and #786's is 0), but the same gap on a real cash vendor_payment or
--    salary_payment reversal would double-credit the wallet for real.
--    Reversing a correction row the same way would flip a ledger entry back
--    to "paid" while crediting a wallet that was never debited for it.
-- 2. No row lock (plain SELECT, not FOR UPDATE) -- the above race is also a
--    concurrency gap, not just a missing status check.
-- 3. The wallet credit branch fired for EVERY vendor_payment reversal
--    regardless of payment mode, even though 00234 stopped debiting the
--    wallet for bank-mode vendor payments -- reversing a bank-mode payment
--    credited cash that never left the wallet. The salary_payment branch
--    already correctly checked mode='cash'; vendor_payment didn't.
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

  RETURN v_new_id;
END;
$function$;
