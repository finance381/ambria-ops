-- Wallet's Collect action gets a third collection type: Restro Collection,
-- the daily till reconciliation for a Restro outlet across every channel it
-- actually takes money through in one sitting (Cash/Card/UPI/Zomato Online/
-- Zomato District/Swiggy Online/Swiggy Dineout), instead of one collection
-- per channel. Mirrors Other Income (00219/00220) where it makes sense --
-- backdatable date, optional receipt photo (confirmed with the user: unlike
-- Other Income's receipt, this one isn't required) -- but differs in two
-- ways Other Income never had to deal with:
--
--  1. Only Cash ever touches the wallet (same rule every collection kind
--     uses) -- everything else (Card/UPI/the four aggregator channels)
--     posts straight to the ledger as income, no wallet step, same
--     mechanism Other Income's bank mode already uses (cost_transfers,
--     from_party_type='expense', to_party_type='external' -- confirmed via
--     v_ledger: that side gets a NEGATIVE amount_paise, a credit reducing
--     the expense type's net spend).
--  2. Several channels can be non-zero on the SAME entry (a day with both
--     cash and card sales, say) -- unlike Other Income's single mode
--     toggle, this folds the whole day's non-cash total into one
--     cost_transfers row rather than per-channel. Two wallet_transactions
--     rows come out of one submission at most: one sized to the cash leg
--     (payment_mode='cash', the only one that moves balance_paise, same
--     invariant every existing collection kind preserves), one sized to the
--     non-cash total (payment_mode='bank', log-only, same as Other
--     Income's own bank-mode row) -- never one row mixing the two, which
--     would break "amount_paise == this row's actual balance delta" for
--     every cash row elsewhere in this app.
--
-- Location picks the expense type automatically (confirmed with the user,
-- then ground-truthed via introspection): department is always Venue
-- (department_id 22, directly on expense_types.department_id, not via a
-- sub_department), expense type is "ARC Expenses (Restro Cafe Palam)" (id 52)
-- for Restro Cafe Palam, "ACJ Expenses (Cafe Janakpuri)" (id 54) for Cafe
-- Janakpuri -- resolved by name inside the function rather than hardcoded
-- ids, so a future rename doesn't need a new migration, only a name match
-- here to keep in step with.

CREATE TABLE public.restro_collections (
  id bigserial PRIMARY KEY,
  location text NOT NULL CHECK (location IN ('cafe_palam', 'cafe_janakpuri')),
  collection_date date NOT NULL,
  cash_paise bigint NOT NULL DEFAULT 0 CHECK (cash_paise >= 0),
  card_paise bigint NOT NULL DEFAULT 0 CHECK (card_paise >= 0),
  upi_paise bigint NOT NULL DEFAULT 0 CHECK (upi_paise >= 0),
  zomato_online_paise bigint NOT NULL DEFAULT 0 CHECK (zomato_online_paise >= 0),
  zomato_district_paise bigint NOT NULL DEFAULT 0 CHECK (zomato_district_paise >= 0),
  swiggy_online_paise bigint NOT NULL DEFAULT 0 CHECK (swiggy_online_paise >= 0),
  swiggy_dineout_paise bigint NOT NULL DEFAULT 0 CHECK (swiggy_dineout_paise >= 0),
  description text,
  receipt_path text,
  receipt_no text,
  expense_type_id integer REFERENCES public.expense_types(id),
  cash_wallet_tx_id uuid,
  ledger_wallet_tx_id uuid,
  cost_transfer_id bigint REFERENCES public.cost_transfers(id),
  collected_by uuid NOT NULL DEFAULT auth.uid() REFERENCES public.profiles(id),
  cancelled_by uuid REFERENCES public.profiles(id),
  cancelled_at timestamptz,
  cancelled_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cash_paise + card_paise + upi_paise + zomato_online_paise + zomato_district_paise + swiggy_online_paise + swiggy_dineout_paise > 0)
);
ALTER TABLE public.restro_collections ENABLE ROW LEVEL SECURITY;
-- Same shape as other_income_entries' own policies -- direct writes denied,
-- everything goes through fn_wallet_collect_restro/fn_wallet_collect_restro_cancel.
CREATE POLICY rc_deny_write ON public.restro_collections FOR ALL USING (false) WITH CHECK (false);
CREATE POLICY rc_select ON public.restro_collections FOR SELECT USING (
  collected_by = auth.uid() OR fn_can_view_user(collected_by)
);

-- Other Income's own receipt series ('O') needed this same widening in
-- 00235 when it was first added -- receipt_counters predates this repo's
-- migration history, its check constraint only ever allows the letters
-- already listed here.
ALTER TABLE public.receipt_counters DROP CONSTRAINT receipt_counters_mode_letter_check;
ALTER TABLE public.receipt_counters
  ADD CONSTRAINT receipt_counters_mode_letter_check
  CHECK (mode_letter = ANY (ARRAY['B'::bpchar, 'C'::bpchar, 'O'::bpchar, 'R'::bpchar]));

CREATE OR REPLACE FUNCTION public.fn_wallet_collect_restro(
  p_location text,
  p_collection_date date,
  p_cash_paise bigint DEFAULT 0,
  p_card_paise bigint DEFAULT 0,
  p_upi_paise bigint DEFAULT 0,
  p_zomato_online_paise bigint DEFAULT 0,
  p_zomato_district_paise bigint DEFAULT 0,
  p_swiggy_online_paise bigint DEFAULT 0,
  p_swiggy_dineout_paise bigint DEFAULT 0,
  p_description text DEFAULT NULL,
  p_receipt_path text DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_wallet public.wallets%ROWTYPE;
  v_new_bal bigint;
  v_cash_tx_id uuid;
  v_ledger_tx_id uuid;
  v_transfer_id bigint;
  v_entry_id bigint;
  v_receipt_no text;
  v_expense_type_name text;
  v_expense_type_id integer;
  v_non_cash_paise bigint;
  v_cash_paise bigint;
  v_card_paise bigint;
  v_upi_paise bigint;
  v_zomato_online_paise bigint;
  v_zomato_district_paise bigint;
  v_swiggy_online_paise bigint;
  v_swiggy_dineout_paise bigint;
  v_location_label text;
BEGIN
  IF p_location NOT IN ('cafe_palam', 'cafe_janakpuri') THEN RAISE EXCEPTION 'invalid location'; END IF;
  IF p_collection_date IS NULL THEN RAISE EXCEPTION 'collection date is required'; END IF;

  v_cash_paise := GREATEST(COALESCE(p_cash_paise, 0), 0);
  v_card_paise := GREATEST(COALESCE(p_card_paise, 0), 0);
  v_upi_paise := GREATEST(COALESCE(p_upi_paise, 0), 0);
  v_zomato_online_paise := GREATEST(COALESCE(p_zomato_online_paise, 0), 0);
  v_zomato_district_paise := GREATEST(COALESCE(p_zomato_district_paise, 0), 0);
  v_swiggy_online_paise := GREATEST(COALESCE(p_swiggy_online_paise, 0), 0);
  v_swiggy_dineout_paise := GREATEST(COALESCE(p_swiggy_dineout_paise, 0), 0);
  v_non_cash_paise := v_card_paise + v_upi_paise + v_zomato_online_paise + v_zomato_district_paise + v_swiggy_online_paise + v_swiggy_dineout_paise;
  IF v_cash_paise + v_non_cash_paise <= 0 THEN RAISE EXCEPTION 'enter at least one collection amount'; END IF;

  v_location_label := CASE p_location WHEN 'cafe_palam' THEN 'Restro Cafe Palam' ELSE 'Cafe Janakpuri' END;
  -- Confirmed live via introspection (2026-12-04): expense_type_id 52/54,
  -- both department_id 22 ("Venue") directly, not via a sub_department --
  -- full names include the parenthetical, not just "ARC Expenses"/"ACJ Expenses".
  v_expense_type_name := CASE p_location WHEN 'cafe_palam' THEN 'ARC Expenses (Restro Cafe Palam)' ELSE 'ACJ Expenses (Cafe Janakpuri)' END;

  SELECT et.id INTO v_expense_type_id
  FROM public.expense_types et
  LEFT JOIN public.departments d ON d.id = et.department_id
  LEFT JOIN public.sub_departments sd ON sd.id = et.sub_department_id
  LEFT JOIN public.departments d2 ON d2.id = sd.department_id
  WHERE et.name = v_expense_type_name AND et.active AND COALESCE(d.name, d2.name) = 'Venue'
  LIMIT 1;
  IF v_expense_type_id IS NULL THEN
    RAISE EXCEPTION 'Expense type "%" not found under the Venue department -- ask an admin to check Categories > Expense Types', v_expense_type_name
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

  -- Only cash physically sits with the collector — only cash moves the
  -- wallet (same rule as fn_wallet_collect/fn_wallet_collect_other_income).
  v_new_bal := v_wallet.balance_paise + v_cash_paise;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

  -- Own mode letter ('R') rather than reusing an existing series, same
  -- reasoning Other Income's 'O' already established.
  v_receipt_no := fn_next_receipt_no(fn_indian_fy_code(p_collection_date), 'R');

  INSERT INTO public.restro_collections (
    location, collection_date, cash_paise, card_paise, upi_paise,
    zomato_online_paise, zomato_district_paise, swiggy_online_paise, swiggy_dineout_paise,
    description, receipt_path, receipt_no, expense_type_id, collected_by
  ) VALUES (
    p_location, p_collection_date, v_cash_paise, v_card_paise, v_upi_paise,
    v_zomato_online_paise, v_zomato_district_paise, v_swiggy_online_paise, v_swiggy_dineout_paise,
    p_description, p_receipt_path, v_receipt_no, v_expense_type_id, auth.uid()
  )
  RETURNING id INTO v_entry_id;

  IF v_cash_paise > 0 THEN
    INSERT INTO public.wallet_transactions
      (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status, payment_mode, received_image_path, received_at, receipt_no, collection_date)
    VALUES
      (v_wallet.id, 'credit', v_cash_paise, v_new_bal, p_description, 'restro_collection', v_entry_id::text, auth.uid(), 'completed', 'cash', p_receipt_path, now(), v_receipt_no, p_collection_date)
    RETURNING id INTO v_cash_tx_id;
    UPDATE public.restro_collections SET cash_wallet_tx_id = v_cash_tx_id WHERE id = v_entry_id;
  END IF;

  IF v_non_cash_paise > 0 THEN
    -- Log-only row, same as Other Income's bank-mode row — never touches
    -- balance_paise, just gives this leg its own visible entry in the
    -- wallet's own Transactions tab alongside the cash leg above.
    INSERT INTO public.wallet_transactions
      (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status, payment_mode, received_image_path, received_at, receipt_no, collection_date)
    VALUES
      (v_wallet.id, 'credit', v_non_cash_paise, v_new_bal, p_description, 'restro_collection', v_entry_id::text, auth.uid(), 'completed', 'bank', p_receipt_path, now(), v_receipt_no, p_collection_date)
    RETURNING id INTO v_ledger_tx_id;
    UPDATE public.restro_collections SET ledger_wallet_tx_id = v_ledger_tx_id WHERE id = v_entry_id;

    -- Income must be the credit side — v_ledger (confirmed via pg_get_viewdef,
    -- see 00220) gives a from_party_type='expense' row a NEGATIVE amount_paise,
    -- i.e. a credit reducing that expense type's net spend.
    INSERT INTO public.cost_transfers
      (amount_paise, from_party_type, from_expense_type_id, to_party_type, description, reason_note, effective_date, created_by, metadata, receipt_path)
    VALUES
      (v_non_cash_paise, 'expense', v_expense_type_id, 'external',
       'Restro collection (' || v_location_label || '): ' || COALESCE(p_description, ''),
       'Wallet > Collect > Restro Collection', p_collection_date, auth.uid(),
       jsonb_build_object(
         'source', 'restro_collection', 'restro_collection_id', v_entry_id, 'location', p_location,
         'card_paise', v_card_paise, 'upi_paise', v_upi_paise,
         'zomato_online_paise', v_zomato_online_paise, 'zomato_district_paise', v_zomato_district_paise,
         'swiggy_online_paise', v_swiggy_online_paise, 'swiggy_dineout_paise', v_swiggy_dineout_paise
       ),
       p_receipt_path)
    RETURNING id INTO v_transfer_id;

    PERFORM public._post_cost_transfer_ledgers(v_transfer_id);
    UPDATE public.restro_collections SET cost_transfer_id = v_transfer_id WHERE id = v_entry_id;
  END IF;

  RETURN json_build_object(
    'entry_id', v_entry_id,
    'cash_wallet_tx_id', v_cash_tx_id,
    'ledger_wallet_tx_id', v_ledger_tx_id,
    'cost_transfer_id', v_transfer_id,
    'new_balance_paise', v_new_bal,
    'receipt_no', v_receipt_no
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_wallet_collect_restro(text, date, bigint, bigint, bigint, bigint, bigint, bigint, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_wallet_collect_restro(text, date, bigint, bigint, bigint, bigint, bigint, bigint, bigint, text, text) TO authenticated;

-- Cancel — keyed off the restro_collections entry id rather than a single
-- wallet_transactions id (fn_wallet_collect_other_income_cancel's own
-- pattern), since one entry can carry two wallet_transactions rows (cash +
-- ledger-log) plus one cost_transfer that all need reversing together as
-- one action, regardless of which of the up-to-two rows the user clicked
-- Cancel from in the Transactions list.
CREATE OR REPLACE FUNCTION public.fn_wallet_collect_restro_cancel(p_entry_id bigint, p_reason text)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_entry     public.restro_collections%rowtype;
  v_wallet    public.wallets%rowtype;
  v_ct        public.cost_transfers%rowtype;
  v_new_bal   bigint;
  v_cash_rev_tx_id uuid;
  v_new_ct_id bigint;
  v_is_admin  boolean;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason required (min 3 chars)'; END IF;

  SELECT * INTO v_entry FROM public.restro_collections WHERE id = p_entry_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'restro collection not found'; END IF;
  IF v_entry.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'already cancelled'; END IF;

  v_is_admin := public.is_admin_user();
  IF NOT (v_is_admin OR v_entry.collected_by = auth.uid()) THEN
    RAISE EXCEPTION 'only admin or the original collector can cancel';
  END IF;

  IF v_entry.cash_wallet_tx_id IS NOT NULL THEN
    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_entry.collected_by FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

    -- Same allow-negative rule 00160 applies to event collections — collected
    -- cash routinely moves on to a cashier/manager well before a cancel
    -- happens.
    v_new_bal := v_wallet.balance_paise - v_entry.cash_paise;
    UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

    INSERT INTO public.wallet_transactions
      (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
    VALUES
      (v_wallet.id, 'debit', v_entry.cash_paise, v_new_bal,
       'Cancel: Restro collection — ' || p_reason, 'restro_collection_cancel', v_entry.id::text, auth.uid(), 'completed')
    RETURNING id INTO v_cash_rev_tx_id;

    UPDATE public.wallet_transactions
    SET status = 'cancelled', cancel_wallet_tx_id = v_cash_rev_tx_id, cancelled_by = auth.uid(), cancelled_at = now(), cancelled_reason = p_reason
    WHERE id = v_entry.cash_wallet_tx_id;
  ELSE
    -- An all-non-cash entry never touched the wallet, so there's nothing to
    -- reverse here -- but still report the wallet's real current balance
    -- rather than leaving new_balance_paise null, matching
    -- fn_wallet_collect_other_income_cancel's own contract (it always
    -- returns a real balance).
    SELECT balance_paise INTO v_new_bal FROM public.wallets WHERE user_id = v_entry.collected_by;
  END IF;

  IF v_entry.ledger_wallet_tx_id IS NOT NULL THEN
    UPDATE public.wallet_transactions
    SET status = 'cancelled', cancelled_by = auth.uid(), cancelled_at = now(), cancelled_reason = p_reason
    WHERE id = v_entry.ledger_wallet_tx_id;
  END IF;

  IF v_entry.cost_transfer_id IS NOT NULL THEN
    SELECT * INTO v_ct FROM public.cost_transfers WHERE id = v_entry.cost_transfer_id FOR UPDATE;
    IF FOUND AND v_ct.reversed_by_id IS NULL AND v_ct.reversal_of IS NULL THEN
      INSERT INTO public.cost_transfers (
        amount_paise,
        from_party_type, from_expense_type_id, from_expense_sub_type_id, from_event_id, from_vendor_id, from_employee_id,
        to_party_type,   to_expense_type_id,   to_expense_sub_type_id,   to_event_id,   to_vendor_id,   to_employee_id,
        description, reason_note, effective_date, reversal_of, created_by, metadata, batch_id
      ) VALUES (
        v_ct.amount_paise,
        v_ct.to_party_type,   v_ct.to_expense_type_id,   v_ct.to_expense_sub_type_id,   v_ct.to_event_id,   v_ct.to_vendor_id,   v_ct.to_employee_id,
        v_ct.from_party_type, v_ct.from_expense_type_id, v_ct.from_expense_sub_type_id, v_ct.from_event_id, v_ct.from_vendor_id, v_ct.from_employee_id,
        'Reversal of #' || v_ct.id || ' — ' || v_ct.description,
        p_reason,
        CURRENT_DATE,
        v_ct.id,
        auth.uid(),
        jsonb_build_object(
          'from_meta', COALESCE(v_ct.metadata->'to_meta', '{}'::jsonb),
          'to_meta',   COALESCE(v_ct.metadata->'from_meta', '{}'::jsonb)
        ),
        gen_random_uuid()
      ) RETURNING id INTO v_new_ct_id;

      UPDATE public.cost_transfers SET reversed_by_id = v_new_ct_id, reversed_at = now() WHERE id = v_ct.id;
      PERFORM public._post_cost_transfer_ledgers(v_new_ct_id);
    END IF;
  END IF;

  UPDATE public.restro_collections
  SET cancelled_by = auth.uid(), cancelled_at = now(), cancelled_reason = p_reason
  WHERE id = v_entry.id;

  RETURN json_build_object('new_balance_paise', v_new_bal);
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_wallet_collect_restro_cancel(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_wallet_collect_restro_cancel(bigint, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
