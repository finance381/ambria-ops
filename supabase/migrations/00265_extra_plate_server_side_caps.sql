-- Two compounding gaps found auditing the extra-plate flow, same "open
-- mint" shape as the rest of this remediation pass:
--
-- 1. fn_extra_plate_issue_create had NO permission check at all (any
--    authenticated user could log any quantity -- including negative -- of
--    "issued" plates against any event), while the client only ever shows
--    this action behind the events.extra_plate_collect permission
--    (ExtraPlateCollect.jsx:76).
-- 2. fn_extra_plate_collect trusted p_plates/p_plates_returned exactly as
--    the client sent them -- p_plates directly drives a real wallet credit
--    (p_plates * rate - discount). ExtraPlateCollect.jsx computes the real
--    chargeable count correctly client-side (totalIssued - combinedReturned
--    - quota, net of what's already been collected -- see its DERIVED
--    section, "n = thisChargeable // derived, locked"), but the RPC itself
--    never recomputes or checks that math -- it only validated p_plates is
--    non-negative.
--
-- Combined, any authenticated user could call fn_extra_plate_issue_create
-- with a huge fabricated plates_count for a real event (step 1 had nothing
-- stopping this), then call fn_extra_plate_collect for that same huge count
-- and have it accepted and credited for real (step 2 had nothing stopping
-- this either) -- end to end, an arbitrary wallet credit with a plausible-
-- looking paper trail.
--
-- Fixed by: adding the same permission check the client already gates both
-- buttons on to both functions; rejecting non-positive issue quantities;
-- and having fn_extra_plate_collect recompute the true max chargeable/
-- returnable bounds itself from the real extra_plate_issues/
-- extra_plate_collections rows (status = 'active', same filter the client
-- itself uses), rejecting anything the client-sent numbers don't actually
-- support. The events row is locked FOR UPDATE for the duration so two
-- concurrent collections against the same event can't both pass the check
-- against the same stale totals.
CREATE OR REPLACE FUNCTION public.fn_extra_plate_issue_create(p_event_id bigint, p_plates integer, p_receipt_path text, p_notes text DEFAULT NULL::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_id    uuid;
  v_evt   bigint;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF NOT public.user_can('events.extra_plate_collect') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_plates IS NULL OR p_plates <= 0 THEN RAISE EXCEPTION 'plates_count must be positive'; END IF;
  IF p_receipt_path IS NULL OR length(trim(p_receipt_path)) = 0 THEN RAISE EXCEPTION 'receipt required'; END IF;

  SELECT id INTO v_evt FROM public.events WHERE id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'event % not found', p_event_id; END IF;

  INSERT INTO public.extra_plate_issues
    (event_id, plates_count, receipt_path, notes, issued_by)
  VALUES
    (p_event_id, p_plates, p_receipt_path, p_notes, v_actor)
  RETURNING id INTO v_id;

  RETURN json_build_object('issue_id', v_id, 'plates_count', p_plates);
END $function$;

CREATE OR REPLACE FUNCTION public.fn_extra_plate_collect(p_event_id bigint, p_plates integer, p_payment_mode text, p_receipt_path text, p_notes text DEFAULT NULL::text, p_discount_paise bigint DEFAULT 0, p_plates_returned integer DEFAULT 0, p_payment_sub_mode text DEFAULT NULL::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_charge_paise      bigint;
  v_rate_paise        bigint;
  v_total_paise       bigint;
  v_net_paise         bigint;
  v_ledger_amt_paise  bigint;
  v_wallet            public.wallets%rowtype;
  v_new_bal           bigint;
  v_tx_id             uuid;
  v_ledger_id         bigint;
  v_epc_id            uuid;
  v_event_name        text;
  v_desc              text;
  v_waste_only        boolean;
  v_sub_mode_label    text;
  v_quota             bigint;
  v_total_issued      bigint;
  v_total_collected_extras bigint;
  v_prior_returned    bigint;
  v_max_chargeable    bigint;
  v_max_returnable    bigint;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF NOT public.user_can('events.extra_plate_collect') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  IF p_plates IS NULL OR p_plates < 0 THEN RAISE EXCEPTION 'plates cannot be negative'; END IF;
  IF p_plates_returned IS NULL OR p_plates_returned < 0 THEN RAISE EXCEPTION 'plates_returned cannot be negative'; END IF;
  IF p_discount_paise IS NULL OR p_discount_paise < 0 THEN RAISE EXCEPTION 'discount cannot be negative'; END IF;

  v_waste_only := (p_plates = 0);

  IF v_waste_only THEN
    IF p_plates_returned <= 0 THEN
      RAISE EXCEPTION 'nothing to log: plates=0 and returned=0';
    END IF;
  ELSE
    IF p_payment_mode NOT IN ('cash','bank') THEN RAISE EXCEPTION 'invalid payment_mode'; END IF;
    IF p_receipt_path IS NULL OR length(trim(p_receipt_path)) = 0 THEN RAISE EXCEPTION 'receipt required'; END IF;

    IF p_payment_mode = 'bank' THEN
      IF p_payment_sub_mode NOT IN ('upi','bank_transfer','cheque','paytm_card_machine','hdfc_card_machine') THEN
        RAISE EXCEPTION 'invalid payment_sub_mode for bank: %', COALESCE(p_payment_sub_mode, '(null)');
      END IF;
    ELSE
      IF p_payment_sub_mode IS NOT NULL THEN
        RAISE EXCEPTION 'payment_sub_mode must be null when payment_mode=cash';
      END IF;
    END IF;
  END IF;

  -- Locked for the duration of this transaction so two concurrent
  -- collections against the same event can't both pass the cap check
  -- below against the same stale totals.
  SELECT extra_plates_charge, event_name, COALESCE(total_plates, 0)
    INTO v_charge_paise, v_event_name, v_quota
  FROM public.events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'event % not found', p_event_id; END IF;

  -- Recompute the real caps from source rows -- same filter and formula
  -- ExtraPlateCollect.jsx itself uses -- rather than trusting the client's
  -- p_plates/p_plates_returned, which otherwise drive a real wallet credit
  -- with nothing server-side checking them against what was ever issued.
  SELECT COALESCE(SUM(plates_count), 0) INTO v_total_issued
  FROM public.extra_plate_issues WHERE event_id = p_event_id AND status = 'active';

  SELECT COALESCE(SUM(extras_charged), 0), COALESCE(SUM(plates_returned), 0)
    INTO v_total_collected_extras, v_prior_returned
  FROM public.extra_plate_collections WHERE event_id = p_event_id AND status = 'active';

  v_max_returnable := GREATEST(0, v_total_issued - v_prior_returned);
  IF p_plates_returned > v_max_returnable THEN
    RAISE EXCEPTION 'plates_returned (%) exceeds what is still out for this event (%)', p_plates_returned, v_max_returnable;
  END IF;

  v_max_chargeable := GREATEST(0, GREATEST(0, v_total_issued - v_prior_returned - p_plates_returned) - v_quota) - v_total_collected_extras;
  v_max_chargeable := GREATEST(0, v_max_chargeable);
  IF p_plates > v_max_chargeable THEN
    RAISE EXCEPTION 'plates (%) exceeds what can be charged for this event right now (max %)', p_plates, v_max_chargeable;
  END IF;

  IF v_waste_only THEN
    v_rate_paise       := COALESCE(v_charge_paise, 0) * 2;
    v_total_paise      := 0;
    v_net_paise        := 0;
    v_ledger_amt_paise := 0;
  ELSE
    IF v_charge_paise IS NULL OR v_charge_paise <= 0 THEN
      RAISE EXCEPTION 'event % has no extra plate rate set on contract', p_event_id;
    END IF;
    v_rate_paise  := v_charge_paise * 2;
    v_total_paise := v_rate_paise * p_plates::bigint;

    IF p_discount_paise > v_total_paise THEN
      RAISE EXCEPTION 'discount ₹% exceeds gross ₹%',
        (p_discount_paise/100.0), (v_total_paise/100.0);
    END IF;

    v_net_paise := v_total_paise - p_discount_paise;

    IF p_payment_mode = 'cash' THEN
      v_ledger_amt_paise := v_net_paise / 10;
    ELSE
      v_ledger_amt_paise := v_net_paise;
    END IF;

    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = auth.uid() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found for caller'; END IF;
    v_new_bal := v_wallet.balance_paise + v_net_paise;
    UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;
  END IF;

  INSERT INTO public.extra_plate_collections
    (event_id, extras_charged, plates_returned, rate_paise, total_paise, discount_paise,
     payment_mode, payment_sub_mode, receipt_path, notes, collected_by)
  VALUES
    (p_event_id, p_plates, p_plates_returned, v_rate_paise, v_total_paise,
     CASE WHEN v_waste_only THEN 0 ELSE p_discount_paise END,
     CASE WHEN v_waste_only THEN NULL ELSE p_payment_mode END,
     CASE WHEN v_waste_only OR p_payment_mode = 'cash' THEN NULL ELSE p_payment_sub_mode END,
     CASE WHEN v_waste_only THEN NULL ELSE p_receipt_path END,
     p_notes, auth.uid())
  RETURNING id INTO v_epc_id;

  IF NOT v_waste_only THEN
    v_sub_mode_label := CASE
      WHEN p_payment_mode = 'bank' AND p_payment_sub_mode IS NOT NULL
        THEN ' [' || p_payment_sub_mode || ']'
      ELSE ''
    END;

    v_desc := 'Extra plates: ' || p_plates || ' × ₹' || (v_rate_paise / 100.0)
           || CASE WHEN p_discount_paise > 0 THEN ' − ₹' || (p_discount_paise / 100.0) || ' disc' ELSE '' END
           || CASE WHEN p_plates_returned > 0 THEN ' (' || p_plates_returned || ' returned)' ELSE '' END
           || v_sub_mode_label
           || ' — ' || coalesce(v_event_name, '');

    INSERT INTO public.wallet_transactions
      (wallet_id, type, amount_paise, balance_after_paise, description,
       reference_type, reference_id, performed_by, status, payment_mode, received_image_path, received_at)
    VALUES
      (v_wallet.id, 'credit', v_net_paise, v_new_bal,
       v_desc,
       'extra_plate_collection', v_epc_id::text, auth.uid(), 'completed', p_payment_mode, p_receipt_path, now())
    RETURNING id INTO v_tx_id;

    INSERT INTO public.event_ledger
      (event_id, entry_type, direction, payment_mode, amount_paise,
       reference_type, reference_id, description, created_by)
    VALUES
      (p_event_id, 'collection', 'in', p_payment_mode, v_ledger_amt_paise,
       'extra_plate_collection', v_epc_id::text,
       v_desc, auth.uid())
    RETURNING id INTO v_ledger_id;

    UPDATE public.extra_plate_collections
       SET wallet_tx_id = v_tx_id, ledger_id = v_ledger_id
     WHERE id = v_epc_id;
  END IF;

  RETURN json_build_object(
    'collection_id',       v_epc_id,
    'wallet_tx_id',        v_tx_id,
    'ledger_id',           v_ledger_id,
    'plates',              p_plates,
    'plates_returned',     p_plates_returned,
    'waste_only',          v_waste_only,
    'payment_sub_mode',    p_payment_sub_mode,
    'rate_paise',          v_rate_paise,
    'total_paise',         v_total_paise,
    'discount_paise',      CASE WHEN v_waste_only THEN 0 ELSE p_discount_paise END,
    'net_paise',           v_net_paise,
    'ledger_amount_paise', v_ledger_amt_paise,
    'new_balance_paise',   v_new_bal
  );
END $function$;

NOTIFY pgrst, 'reload schema';
