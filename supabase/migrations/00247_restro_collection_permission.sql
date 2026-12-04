-- Gate Restro Collection submission behind a dedicated permission key
-- (finance.wallet.restro_collection), same pattern as
-- finance.wallet.cancel_transfer (00072_cancel_transfer_permission_lock.sql).
-- public.user_can() already treats admin/auditor as full-access internally.
-- Client-side, WalletManager.jsx now hides the "Restro Collection" tab in
-- the Collect Payment sheet unless the user has this permission (or is
-- admin/auditor) -- this migration is the real enforcement.
--
-- Only change from 00246_restro_collection.sql: one permission check added
-- at the top of fn_wallet_collect_restro. Everything else is identical.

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
  IF NOT public.user_can('finance.wallet.restro_collection') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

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

  v_new_bal := v_wallet.balance_paise + v_cash_paise;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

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
    INSERT INTO public.wallet_transactions
      (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status, payment_mode, received_image_path, received_at, receipt_no, collection_date)
    VALUES
      (v_wallet.id, 'credit', v_non_cash_paise, v_new_bal, p_description, 'restro_collection', v_entry_id::text, auth.uid(), 'completed', 'bank', p_receipt_path, now(), v_receipt_no, p_collection_date)
    RETURNING id INTO v_ledger_tx_id;
    UPDATE public.restro_collections SET ledger_wallet_tx_id = v_ledger_tx_id WHERE id = v_entry_id;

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

NOTIFY pgrst, 'reload schema';
