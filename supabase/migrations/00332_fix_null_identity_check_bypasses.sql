-- Security review follow-up: the same NULL-comparison bug class already
-- fixed once in fn_replace_expense_allocations (migration 00328) turns up
-- again here. The common shape: a permission/ownership guard written as
-- `IF x != auth.uid() THEN RAISE` or `IF NOT (... OR x = auth.uid()) THEN
-- RAISE`. When the caller has no identity to compare (an anon-key call, or
-- an authenticated session with no matching profiles row), auth.uid() or
-- user_role() reads NULL, the comparison reads NULL instead of true/false,
-- and plpgsql treats a NULL IF-condition as false -- silently skipping the
-- very RAISE that was supposed to block the caller.
--
-- Fixed by switching each affected equality/inequality to the NULL-safe
-- `IS [NOT] DISTINCT FROM`, and by making fn_can_view_user (a shared helper
-- several of these guards OR together) return a real boolean instead of
-- NULL for a caller with no identity -- harmless for every existing RLS
-- caller, since Postgres RLS already treats a NULL USING-clause as "deny",
-- identical to an explicit false.

-- fn_can_view_user: root-cause fix. auth.uid() = target_user_id and
-- user_role() = 'admin' both read NULL for an anon/no-profile caller,
-- which made the whole OR chain NULL instead of false.
CREATE OR REPLACE FUNCTION public.fn_can_view_user(target_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(
    auth.uid() = target_user_id
    OR user_role() = 'admin'
    OR EXISTS (
      SELECT 1 FROM auditor_scopes
      WHERE auditor_id = auth.uid() AND auditee_id = target_user_id
    ),
    false
  );
$function$
;

-- fn_delete_expense_and_refund: v_uid is already checked IS NULL above, but
-- an authenticated caller with no profiles row still reads user_role() as
-- NULL, so `NULL OR user_can(...)` stayed NULL (not false) whenever
-- user_can(...) was also false, and the final `IF NOT (v_is_admin OR ...)`
-- silently skipped its own permission_denied raise.
CREATE OR REPLACE FUNCTION public.fn_delete_expense_and_refund(p_expense_id bigint, p_delete_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_exp expenses%ROWTYPE;
  v_uid uuid := auth.uid();
  v_is_admin boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;

  SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'expense_not_found'; END IF;
  IF v_exp.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'already_deleted'; END IF;

  -- Mirrors ExpenseDetail.jsx's canDelete exactly: the submitter themselves
  -- (only while recorded/flagged), or an admin/finance-approver, any status.
  v_is_admin := COALESCE(user_role() = 'admin', false) OR user_can('finance.expenses.approve');
  IF NOT (v_is_admin OR (v_exp.user_id = v_uid AND v_exp.status IN ('recorded', 'flagged'))) THEN
    RAISE EXCEPTION 'permission_denied';
  END IF;

  UPDATE expenses
  SET deleted_at = now(), deleted_by = v_uid, delete_reason = p_delete_reason
  WHERE id = p_expense_id;

  PERFORM fn_refund_expense_debit(p_expense_id, 'Refund: deleted expense');
END;
$function$
;

-- confirm_transfer: anon-key reachable. `to_user_id <> auth.uid()` read
-- NULL for a pure anon call (no session at all), which let anyone with a
-- transfer's id complete someone else's wallet transfer with zero identity
-- check.
CREATE OR REPLACE FUNCTION public.confirm_transfer(p_transfer_id uuid, p_receiver_image text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_transfer wallet_transfers%ROWTYPE;
  v_sender_wallet wallets%ROWTYPE;
  v_recv_wallet wallets%ROWTYPE;
  v_to_name text;
  v_from_name text;
BEGIN
  SELECT * INTO v_transfer FROM wallet_transfers WHERE id = p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Transfer not found'; END IF;
  IF v_transfer.status <> 'pending' THEN RAISE EXCEPTION 'Transfer is not pending'; END IF;
  IF v_transfer.to_user_id IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'Not the receiver'; END IF;

  SELECT name INTO v_from_name FROM profiles WHERE id = v_transfer.from_user_id;

  -- The sender's debit now happens here, together with the recipient's
  -- credit, instead of back when the transfer was only initiated.
  -- Negative balance allowed by design; no insufficient-balance check.
  SELECT * INTO v_sender_wallet FROM wallets WHERE user_id = v_transfer.from_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sender wallet not found'; END IF;
  UPDATE wallets SET balance_paise = balance_paise - v_transfer.amount_paise WHERE user_id = v_transfer.from_user_id;

  INSERT INTO wallet_transactions (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES (v_sender_wallet.id, 'debit', v_transfer.amount_paise, v_sender_wallet.balance_paise - v_transfer.amount_paise,
          'Transfer: ' || COALESCE(v_transfer.description, ''), 'transfer', p_transfer_id::text, v_transfer.from_user_id, 'completed');

  INSERT INTO wallets (user_id, balance_paise) VALUES (v_transfer.to_user_id, 0) ON CONFLICT (user_id) DO NOTHING;

  UPDATE wallets SET balance_paise = balance_paise + v_transfer.amount_paise WHERE user_id = v_transfer.to_user_id;
  SELECT * INTO v_recv_wallet FROM wallets WHERE user_id = v_transfer.to_user_id;

  INSERT INTO wallet_transactions (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES (v_recv_wallet.id, 'credit', v_transfer.amount_paise, v_recv_wallet.balance_paise,
          'Transfer from ' || COALESCE(v_from_name, 'Unknown') || ': ' || COALESCE(v_transfer.description, ''),
          'transfer', p_transfer_id::text, v_transfer.from_user_id, 'completed');

  UPDATE wallet_transfers SET status = 'completed', receiver_image_path = p_receiver_image, completed_at = now() WHERE id = p_transfer_id;

  SELECT name INTO v_to_name FROM profiles WHERE id = v_transfer.to_user_id;
  PERFORM fn_notify(
    v_transfer.from_user_id, 'transfer_received', 'Transfer confirmed',
    coalesce(v_to_name, 'The recipient') || ' confirmed receiving ' || (v_transfer.amount_paise / 100.0)::numeric(12,2) || ' pts',
    'wallet:' || p_transfer_id
  );
END;
$function$
;

-- fn_convert_expense_requisition_to_expense: anon-key reachable.
-- `requested_by != auth.uid()` read NULL for a pure anon call, which would
-- have let anyone convert someone else's approved requisition into an
-- expense and debit it against the anon caller's (nonexistent) wallet.
CREATE OR REPLACE FUNCTION public.fn_convert_expense_requisition_to_expense(p_req_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_req public.requisitions%ROWTYPE;
  v_exp_id bigint;
  v_alloc jsonb;
  v_dept_name text;
  v_alloc_sum bigint := 0;
  v_remainder bigint;
  v_default_dept_id bigint;
  v_default_dept_name text;
  v_et_dept_id bigint;
  v_et_sub_dept_id bigint;
BEGIN
  SELECT * INTO v_req FROM public.requisitions WHERE id = p_req_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requisition not found' USING ERRCODE = 'P0002';
  END IF;

  -- Idempotent: a requisition already converted (by this call or a prior one
  -- that got this far) just returns the same expense id instead of erroring
  -- or, worse, silently proceeding to create a second one.
  IF v_req.status = 'fulfilled' AND v_req.converted_expense_id IS NOT NULL THEN
    RETURN v_req.converted_expense_id;
  END IF;

  IF v_req.requested_by IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Not your requisition' USING ERRCODE = '42501';
  END IF;
  IF v_req.req_type != 'expense' THEN
    RAISE EXCEPTION 'Not an expense requisition' USING ERRCODE = 'P0001';
  END IF;
  IF v_req.status != 'approved' THEN
    RAISE EXCEPTION 'Requisition is not approved' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.expenses (user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, description, expense_date, status, receipt_path, event_id)
  VALUES (
    v_req.requested_by, gen_random_uuid(), v_req.expense_type_id, v_req.expense_sub_type_id, v_req.expense_amount_paise,
    COALESCE(v_req.purpose, 'From requisition #' || v_req.id), COALESCE(v_req.expense_date, current_date),
    'recorded', v_req.receipt_path, v_req.event_id
  )
  RETURNING id INTO v_exp_id;

  -- Copy whatever allocations the requisition's own form carried, resolving
  -- each row's real department name from department_id (never the
  -- requisition's own free-text `department` field, which doesn't
  -- necessarily match departments.name).
  FOR v_alloc IN SELECT * FROM jsonb_array_elements(COALESCE(v_req.expense_alloc_json, '[]'::jsonb))
  LOOP
    v_dept_name := NULL;
    IF v_alloc->>'department_id' IS NOT NULL THEN
      SELECT name INTO v_dept_name FROM public.departments WHERE id = (v_alloc->>'department_id')::bigint;
      IF v_dept_name IS NULL THEN
        RAISE EXCEPTION 'Department #% on this requisition''s allocation could not be found -- it may be inactive or deleted. Ask an admin to check Categories > Departments.', v_alloc->>'department_id' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    INSERT INTO public.expense_allocations (expense_id, department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, source)
    VALUES (
      v_exp_id, v_dept_name, (v_alloc->>'department_id')::bigint, (v_alloc->>'venue_id')::bigint,
      COALESCE((v_alloc->>'amount_paise')::bigint, 0),
      COALESCE((v_alloc->>'expense_type_id')::bigint, v_req.expense_type_id),
      COALESCE((v_alloc->>'expense_sub_type_id')::bigint, v_req.expense_sub_type_id),
      'allocation'
    );
    v_alloc_sum := v_alloc_sum + COALESCE((v_alloc->>'amount_paise')::bigint, 0);
  END LOOP;

  -- Auto-default the unallocated remainder from the requisition's own top-level
  -- type, same as ExpenseForm.jsx's own auto_default mechanism.
  v_remainder := COALESCE(v_req.expense_amount_paise, 0) - v_alloc_sum;
  IF v_remainder > 0 AND v_req.expense_type_id IS NOT NULL THEN
    SELECT department_id, sub_department_id INTO v_et_dept_id, v_et_sub_dept_id
    FROM public.expense_types WHERE id = v_req.expense_type_id;

    v_default_dept_id := v_et_dept_id;
    IF v_default_dept_id IS NULL AND v_et_sub_dept_id IS NOT NULL THEN
      SELECT department_id INTO v_default_dept_id FROM public.sub_departments WHERE id = v_et_sub_dept_id;
    END IF;

    IF v_default_dept_id IS NOT NULL THEN
      SELECT name INTO v_default_dept_name FROM public.departments WHERE id = v_default_dept_id;
      IF v_default_dept_name IS NULL THEN
        RAISE EXCEPTION 'Expense type''s department #% could not be found -- it may be inactive or deleted. Ask an admin to check Categories > Departments.', v_default_dept_id USING ERRCODE = 'P0001';
      END IF;
    END IF;

    INSERT INTO public.expense_allocations (expense_id, department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, source)
    VALUES (v_exp_id, v_default_dept_name, v_default_dept_id, NULL, v_remainder, v_req.expense_type_id, v_req.expense_sub_type_id, 'auto_default');
  END IF;

  PERFORM public.wallet_self_debit(
    v_req.expense_amount_paise,
    'Expense: ' || left(COALESCE(v_req.purpose, ''), 50),
    'expense',
    v_exp_id::text
  );

  UPDATE public.requisitions SET status = 'fulfilled', converted_expense_id = v_exp_id WHERE id = p_req_id;

  RETURN v_exp_id;
END;
$function$
;

-- rpc_wa_quicksend_cancel_scheduled: anon-key reachable.
-- `created_by != auth.uid()` read NULL for a pure anon call, which would
-- have let anyone cancel anyone else's scheduled WhatsApp send.
CREATE OR REPLACE FUNCTION public.rpc_wa_quicksend_cancel_scheduled(p_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_row record;
BEGIN
  SELECT * INTO v_row FROM public.wa_quicksend_scheduled WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_row.status != 'pending' THEN RAISE EXCEPTION 'not_pending'; END IF;
  IF v_row.created_by IS DISTINCT FROM auth.uid() AND NOT user_can('broadcast.settings') THEN RAISE EXCEPTION 'permission_denied'; END IF;
  UPDATE public.wa_quicksend_scheduled SET status = 'cancelled' WHERE id = p_id;
END;
$function$
;

-- fn_unlock_wallet: anon-key reachable. `v_wallet.user_id = auth.uid()` read
-- NULL for a pure anon call, and fn_can_view_user(...) read NULL too before
-- its own fix above -- both legs of the OR going NULL, with user_can(...)
-- false, left the whole permission check NULL instead of false, letting an
-- anon caller past the guard to attempt PIN guesses on any wallet.
CREATE OR REPLACE FUNCTION public.fn_unlock_wallet(p_wallet_id uuid, p_pin text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_lock public.wallet_locks%rowtype;
  v_attempts int;
BEGIN
  SELECT * INTO v_wallet FROM public.wallets WHERE id = p_wallet_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet not found';
  END IF;
  IF NOT (v_wallet.user_id IS NOT DISTINCT FROM auth.uid() OR fn_can_view_user(v_wallet.user_id) OR user_can('finance.wallet.manage_lock')) THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  -- FOR UPDATE serializes concurrent unlock attempts against this one
  -- wallet, so several guesses fired in parallel can't each read the same
  -- pre-increment failed_attempts and all slip in under the 5-strike cap
  -- before any of their increments commit.
  SELECT * INTO v_lock FROM public.wallet_locks WHERE wallet_id = p_wallet_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN true; -- not locked at all -- nothing to unlock
  END IF;

  IF v_lock.locked_out_until IS NOT NULL AND v_lock.locked_out_until > now() THEN
    RAISE EXCEPTION 'too many wrong attempts -- try again later';
  END IF;

  -- An expired lockout doesn't forgive the strikes that caused it, but it
  -- does mean the next wrong guess starts a fresh count instead of
  -- instantly re-triggering another 15-minute lockout off whatever count
  -- was sitting here from the last window.
  v_attempts := CASE WHEN v_lock.locked_out_until IS NOT NULL AND v_lock.locked_out_until <= now() THEN 0 ELSE v_lock.failed_attempts END;

  -- IS DISTINCT FROM (not <>) so a NULL p_pin is treated as simply wrong,
  -- not as "comparison is NULL, condition is NULL, skip this branch" --
  -- plpgsql treats a NULL IF-condition as false, which would have let
  -- `p_pin: null` unlock any wallet with no PIN check at all.
  IF p_pin IS NULL OR v_lock.pin IS DISTINCT FROM trim(p_pin) THEN
    UPDATE public.wallet_locks
    SET failed_attempts = v_attempts + 1,
        locked_out_until = CASE WHEN v_attempts + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END
    WHERE wallet_id = p_wallet_id;
    RETURN false;
  END IF;

  UPDATE public.wallet_locks SET failed_attempts = 0, locked_out_until = NULL WHERE wallet_id = p_wallet_id;

  INSERT INTO public.wallet_unlock_sessions (wallet_id, unlocked_by, unlocked_until)
  VALUES (p_wallet_id, auth.uid(), now() + interval '10 minutes')
  ON CONFLICT (wallet_id, unlocked_by) DO UPDATE SET unlocked_until = now() + interval '10 minutes', created_at = now();

  RETURN true;
END;
$function$
;

-- fn_wallet_collect_restro_cancel: not anon-reachable (no anon grant), but
-- same bug pattern for an authenticated caller with no profiles row --
-- `collected_by = auth.uid()` read NULL, leaving the OR with is_admin_user()
-- (false) at NULL instead of false.
CREATE OR REPLACE FUNCTION public.fn_wallet_collect_restro_cancel(p_entry_id bigint, p_reason text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_entry     public.restro_collections%rowtype;
  v_wallet    public.wallets%rowtype;
  v_ct        public.cost_transfers%rowtype;
  v_new_bal   bigint;
  v_wallet_id uuid;
  v_cash_rev_tx_id uuid;
  v_new_ct_id bigint;
  v_is_admin  boolean;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason required (min 3 chars)'; END IF;

  SELECT * INTO v_entry FROM public.restro_collections WHERE id = p_entry_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'restro collection not found'; END IF;
  IF v_entry.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'already cancelled'; END IF;

  v_is_admin := public.is_admin_user();
  IF NOT (v_is_admin OR v_entry.collected_by IS NOT DISTINCT FROM auth.uid()) THEN
    RAISE EXCEPTION 'only admin or the original collector can cancel';
  END IF;

  IF v_entry.cash_wallet_tx_id IS NOT NULL THEN
    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_entry.collected_by FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;
    v_wallet_id := v_wallet.id;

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
    -- returns a real balance, subject to the same lock-visibility check).
    SELECT id, balance_paise INTO v_wallet_id, v_new_bal FROM public.wallets WHERE user_id = v_entry.collected_by;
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

  RETURN json_build_object('new_balance_paise', CASE WHEN public.fn_wallet_lock_visible(v_wallet_id) THEN v_new_bal ELSE NULL END);
END;
$function$
;

-- fn_wallet_collect_other_income_cancel: not anon-reachable (no anon
-- grant), same fix as fn_wallet_collect_restro_cancel above.
CREATE OR REPLACE FUNCTION public.fn_wallet_collect_other_income_cancel(p_txn_id uuid, p_reason text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_orig      public.wallet_transactions%rowtype;
  v_entry     public.other_income_entries%rowtype;
  v_ct        public.cost_transfers%rowtype;
  v_wallet    public.wallets%rowtype;
  v_new_bal   bigint;
  v_rev_tx_id uuid;
  v_new_ct_id bigint;
  v_is_admin  boolean;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason required (min 3 chars)'; END IF;

  SELECT * INTO v_orig FROM public.wallet_transactions WHERE id = p_txn_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found'; END IF;
  IF v_orig.reference_type <> 'other_income' THEN RAISE EXCEPTION 'only other_income txns can be cancelled here'; END IF;
  IF v_orig.status = 'cancelled' THEN RAISE EXCEPTION 'already cancelled'; END IF;
  IF v_orig.cancel_wallet_tx_id IS NOT NULL THEN RAISE EXCEPTION 'already cancelled'; END IF;

  v_is_admin := public.is_admin_user();
  IF NOT (v_is_admin OR v_orig.performed_by IS NOT DISTINCT FROM auth.uid()) THEN
    RAISE EXCEPTION 'only admin or the original collector can cancel';
  END IF;

  SELECT * INTO v_entry FROM public.other_income_entries WHERE id = v_orig.reference_id::bigint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'other income entry not found'; END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE id = v_orig.wallet_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

  -- Only cash was ever credited to the wallet (see fn_wallet_collect_other_income) --
  -- only cash reverses it back out, same allow-negative rule 00160 already
  -- applies to event collections (collected cash routinely moves on to a
  -- cashier/manager well before a cancel happens).
  IF v_orig.payment_mode = 'cash' THEN
    v_new_bal := v_wallet.balance_paise - v_orig.amount_paise;
  ELSE
    v_new_bal := v_wallet.balance_paise;
  END IF;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES
    (v_wallet.id, 'debit', v_orig.amount_paise, v_new_bal,
     'Cancel: ' || COALESCE(v_orig.description, 'other income') || ' — ' || p_reason,
     'other_income_cancel', v_orig.id::text, auth.uid(), 'completed')
  RETURNING id INTO v_rev_tx_id;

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

  UPDATE public.wallet_transactions
  SET status              = 'cancelled',
      cancel_wallet_tx_id = v_rev_tx_id,
      cancelled_by        = auth.uid(),
      cancelled_at        = now(),
      cancelled_reason    = p_reason
  WHERE id = p_txn_id;

  UPDATE public.other_income_entries
  SET cancelled_by = auth.uid(), cancelled_at = now(), cancelled_reason = p_reason
  WHERE id = v_entry.id;

  RETURN json_build_object(
    'cancel_wallet_tx_id', v_rev_tx_id,
    'new_balance_paise',   CASE WHEN public.fn_wallet_lock_visible(v_wallet.id) THEN v_new_bal ELSE NULL END
  );
END;
$function$
;
