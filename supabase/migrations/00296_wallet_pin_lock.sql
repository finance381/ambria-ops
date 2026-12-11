-- Harsh Vardhan's wallet carries an unusually large balance and the
-- business wants it hidden behind a PIN known only to Rajnish -- not just
-- hidden in the UI, but unreadable at the RLS level too, so neither the
-- wallet's own owner nor any fn_can_view_user() admin/auditor can pull the
-- real balance/transactions straight off wallets/wallet_transactions
-- without first unlocking it for up to 10 minutes. Built as a general
-- per-wallet lock (not hardcoded to one user_id), since the mechanism is
-- identical for any future "critical" wallet.
--
-- wallets_select / wt_select below are the exact live policies (confirmed
-- via pg_policies -- they were created directly in Studio, never migrated)
-- with one new AND clause appended; every other table/grant in this
-- migration is new.

-- The PIN itself, stored retrievable (not hashed) -- Rajnish explicitly
-- needs to be able to re-view it if he forgets. No grants at all: like
-- every other money-adjacent table in this app, this is only ever touched
-- through the SECURITY DEFINER RPCs below, each gated on
-- finance.wallet.manage_lock.
CREATE TABLE public.wallet_locks (
  wallet_id bigint PRIMARY KEY REFERENCES public.wallets(id) ON DELETE CASCADE,
  pin text NOT NULL,
  set_by uuid NOT NULL REFERENCES public.profiles(id),
  set_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  failed_attempts int NOT NULL DEFAULT 0,
  locked_out_until timestamptz
);
ALTER TABLE public.wallet_locks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wallet_locks FROM authenticated, anon;

-- "Unlocked for the session" truth, server-side -- a client timer alone
-- could not stop someone from re-reading wallets/wallet_transactions
-- directly once authenticated, since the Supabase client talks straight to
-- PostgREST. unlocked_until is what fn_wallet_lock_visible below actually
-- checks. The UNIQUE constraint lets fn_unlock_wallet upsert instead of
-- piling up a new row every time the same person re-unlocks the same
-- wallet.
CREATE TABLE public.wallet_unlock_sessions (
  id bigserial PRIMARY KEY,
  wallet_id bigint NOT NULL REFERENCES public.wallets(id) ON DELETE CASCADE,
  unlocked_by uuid NOT NULL REFERENCES public.profiles(id),
  unlocked_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (wallet_id, unlocked_by)
);
ALTER TABLE public.wallet_unlock_sessions ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE ON public.wallet_unlock_sessions FROM authenticated, anon;
DROP POLICY IF EXISTS wallet_unlock_sessions_select_own ON public.wallet_unlock_sessions;
CREATE POLICY wallet_unlock_sessions_select_own ON public.wallet_unlock_sessions
  FOR SELECT USING (unlocked_by = auth.uid());

-- No-RLS safe view -- exposes which wallets are locked (and whose) with no
-- balance/pin, so a locked wallet can still render as "Locked" in the admin
-- list and so the client has a wallet_id to unlock against even while the
-- real wallets row is hidden by the tightened policy below.
CREATE OR REPLACE VIEW public.v_wallet_lock_status AS
SELECT w.id AS wallet_id, w.user_id, (wl.wallet_id IS NOT NULL) AS is_locked
FROM public.wallets w
LEFT JOIN public.wallet_locks wl ON wl.wallet_id = w.id;
GRANT SELECT ON public.v_wallet_lock_status TO authenticated;

-- RLS policy expressions run with the privileges of whoever is actually
-- querying -- an ordinary `authenticated` caller, with no grant on
-- wallet_locks/wallet_unlock_sessions (both REVOKEd ALL above). A policy
-- that referenced those tables directly would fail "permission denied for
-- table wallet_locks" on every single wallet read, locked or not. This
-- SECURITY DEFINER wrapper is what fn_can_view_user already has to be for
-- the exact same reason, and is what actually gets called from inside the
-- policies and from the collect/cancel RPCs patched further down.
CREATE OR REPLACE FUNCTION public.fn_wallet_lock_visible(p_wallet_id bigint)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path TO 'public' AS $$
  SELECT
    NOT EXISTS (SELECT 1 FROM public.wallet_locks wl WHERE wl.wallet_id = p_wallet_id)
    OR public.user_can('finance.wallet.manage_lock')
    OR EXISTS (
      SELECT 1 FROM public.wallet_unlock_sessions us
      WHERE us.wallet_id = p_wallet_id AND us.unlocked_by = auth.uid() AND us.unlocked_until > now()
    )
$$;
GRANT EXECUTE ON FUNCTION public.fn_wallet_lock_visible(bigint) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_set_wallet_pin(p_wallet_id bigint, p_pin text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT user_can('finance.wallet.manage_lock') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_pin IS NULL OR length(trim(p_pin)) < 4 THEN
    RAISE EXCEPTION 'PIN must be at least 4 characters';
  END IF;
  INSERT INTO public.wallet_locks (wallet_id, pin, set_by, set_at, updated_at, failed_attempts, locked_out_until)
  VALUES (p_wallet_id, trim(p_pin), auth.uid(), now(), now(), 0, NULL)
  ON CONFLICT (wallet_id) DO UPDATE
    SET pin = excluded.pin, set_by = excluded.set_by, updated_at = now(), failed_attempts = 0, locked_out_until = NULL;
  -- Rotating the PIN revokes every existing unlock -- knowledge of the old
  -- PIN shouldn't keep working once Rajnish deliberately changes it.
  DELETE FROM public.wallet_unlock_sessions WHERE wallet_id = p_wallet_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_get_wallet_pin(p_wallet_id bigint)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_pin text;
BEGIN
  IF NOT user_can('finance.wallet.manage_lock') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  SELECT pin INTO v_pin FROM public.wallet_locks WHERE wallet_id = p_wallet_id;
  RETURN v_pin;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_remove_wallet_lock(p_wallet_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT user_can('finance.wallet.manage_lock') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  DELETE FROM public.wallet_unlock_sessions WHERE wallet_id = p_wallet_id;
  DELETE FROM public.wallet_locks WHERE wallet_id = p_wallet_id;
END;
$$;

-- Anyone can call this (not manage_lock-gated) -- unlocking with the right
-- PIN is the whole point for the wallet's own owner and for any admin/
-- auditor who already has fn_can_view_user visibility. The authorization
-- check below mirrors wallets_select's own base condition exactly, so this
-- can't be used to probe PINs for a wallet the caller has no business
-- looking at in the first place, locked or not.
CREATE OR REPLACE FUNCTION public.fn_unlock_wallet(p_wallet_id bigint, p_pin text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_wallet public.wallets%rowtype;
  v_lock public.wallet_locks%rowtype;
  v_attempts int;
BEGIN
  SELECT * INTO v_wallet FROM public.wallets WHERE id = p_wallet_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet not found';
  END IF;
  IF NOT (v_wallet.user_id = auth.uid() OR fn_can_view_user(v_wallet.user_id) OR user_can('finance.wallet.manage_lock')) THEN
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
$$;

GRANT EXECUTE ON FUNCTION public.fn_set_wallet_pin(bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_get_wallet_pin(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_remove_wallet_lock(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_unlock_wallet(bigint, text) TO authenticated;

-- wallets_select / wt_select, exactly as pg_policies reported them live,
-- each with one new AND clause: a row whose wallet is locked is hidden
-- unless the caller holds finance.wallet.manage_lock (Rajnish -- he can
-- already reveal the plaintext PIN on demand, so gating him too would be
-- friction, not security) or has an active, unexpired unlock session of
-- their own for that exact wallet. fn_wallet_lock_visible, not an inline
-- subquery, because the policy itself has no grant on wallet_locks/
-- wallet_unlock_sessions to read from directly.
DROP POLICY IF EXISTS wallets_select ON public.wallets;
CREATE POLICY wallets_select ON public.wallets
  FOR SELECT USING (
    (user_id = auth.uid() OR fn_can_view_user(user_id))
    AND fn_wallet_lock_visible(id)
  );

DROP POLICY IF EXISTS wt_select ON public.wallet_transactions;
CREATE POLICY wt_select ON public.wallet_transactions
  FOR SELECT USING (
    (
      wallet_id IN (SELECT wallets.id FROM public.wallets WHERE wallets.user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.wallets w WHERE w.id = wallet_transactions.wallet_id AND fn_can_view_user(w.user_id))
    )
    AND fn_wallet_lock_visible(wallet_id)
  );

-- ═══════════════════════════════════════════════════════════════════════
-- The RLS tightening above only covers direct table reads. Every function
-- below runs SECURITY DEFINER and echoes the collector's own post-
-- transaction new_balance_paise straight back in its JSON result --
-- bypassing RLS entirely, by design, same as every other money RPC in this
-- app. That return value is the one place each of them needs to go blank
-- (never the transaction itself, never any other field) when the wallet it
-- just touched is locked and the caller has no business seeing its number
-- yet. Each body below is otherwise byte-for-byte the live definition
-- (confirmed against its own migration file -- 00102, 00220, 00248, 00271,
-- 00160, 00238, 00246 respectively, none redefined again since).
-- ═══════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.fn_wallet_collect(
  p_event_id bigint,
  p_payment_mode text,
  p_amount_paise bigint,
  p_description text,
  p_receipt_path text,
  p_bank_payment_type text DEFAULT NULL::text,
  p_collection_date date DEFAULT NULL::date
)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_new_bal bigint;
  v_tx_id uuid;
  v_ledger_id bigint;
  v_ledger_amount_paise bigint;
  v_agreed bigint;
  v_collected bigint;
  v_pending_after bigint;
  v_over boolean := false;
  v_event_exists boolean;
  v_receipt_no text;
  v_mode_letter char;
BEGIN
  IF p_payment_mode NOT IN ('cash','bank') THEN RAISE EXCEPTION 'invalid payment_mode'; END IF;
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN RAISE EXCEPTION 'amount must be positive'; END IF;
  IF p_payment_mode = 'bank' AND (p_receipt_path IS NULL OR length(trim(p_receipt_path)) = 0) THEN
    RAISE EXCEPTION 'receipt required for bank collections';
  END IF;
  IF p_payment_mode = 'bank' AND (p_bank_payment_type IS NULL OR length(trim(p_bank_payment_type)) = 0) THEN
    RAISE EXCEPTION 'payment type required for bank collections';
  END IF;
  SELECT true INTO v_event_exists FROM public.events WHERE id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'event not found'; END IF;
  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

  IF p_payment_mode = 'cash' THEN
    v_ledger_amount_paise := p_amount_paise / 10;
  ELSE
    v_ledger_amount_paise := p_amount_paise;
  END IF;

  -- Only cash physically sits with the collector — only cash moves the wallet.
  IF p_payment_mode = 'cash' THEN
    v_new_bal := v_wallet.balance_paise + p_amount_paise;
  ELSE
    v_new_bal := v_wallet.balance_paise;
  END IF;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

  v_mode_letter := CASE p_payment_mode WHEN 'cash' THEN 'C' ELSE 'B' END;
  v_receipt_no := fn_next_receipt_no(fn_indian_fy_code(current_date), v_mode_letter);

  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status, payment_mode, bank_payment_type, received_image_path, received_at, receipt_no, collection_date)
  VALUES
    (v_wallet.id, 'credit', p_amount_paise, v_new_bal, p_description, 'collection', p_event_id::text, auth.uid(), 'completed', p_payment_mode, p_bank_payment_type, p_receipt_path, now(), v_receipt_no, coalesce(p_collection_date, current_date))
  RETURNING id INTO v_tx_id;

  INSERT INTO public.event_ledger
    (event_id, entry_type, direction, payment_mode, amount_paise, reference_type, reference_id, description, created_by)
  VALUES
    (p_event_id, 'collection', 'in', p_payment_mode, v_ledger_amount_paise, 'wallet_transaction', v_tx_id::text, p_description, auth.uid())
  RETURNING id INTO v_ledger_id;

  SELECT
    CASE WHEN p_payment_mode='cash' THEN COALESCE(agreed_cash_paise, 0) ELSE COALESCE(agreed_bank_paise, 0) END,
    CASE WHEN p_payment_mode='cash'
      THEN (SELECT COALESCE(SUM(amount_paise),0) FROM public.event_ledger WHERE event_id = p_event_id AND direction='in' AND payment_mode='cash')
      ELSE (SELECT COALESCE(SUM(amount_paise),0) FROM public.event_ledger WHERE event_id = p_event_id AND direction='in' AND payment_mode='bank')
    END
  INTO v_agreed, v_collected
  FROM public.events WHERE id = p_event_id;
  v_pending_after := v_agreed - v_collected;
  IF v_agreed > 0 AND v_pending_after < 0 THEN v_over := true; END IF;

  RETURN json_build_object(
    'wallet_tx_id', v_tx_id,
    'receipt_no', v_receipt_no,
    'ledger_id', v_ledger_id,
    'new_balance_paise', CASE WHEN public.fn_wallet_lock_visible(v_wallet.id) THEN v_new_bal ELSE NULL END,
    'over_agreed', v_over,
    'pending_after_paise', v_pending_after,
    'ledger_amount_paise', v_ledger_amount_paise
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_wallet_collect_other_income(
  p_income_type_id bigint,
  p_payment_mode text,
  p_amount_paise bigint,
  p_description text,
  p_receipt_path text,
  p_bank_payment_type text DEFAULT NULL,
  p_entry_date date DEFAULT NULL,
  p_department_id bigint DEFAULT NULL,
  p_expense_type_id integer DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_wallet public.wallets%ROWTYPE;
  v_new_bal bigint;
  v_tx_id uuid;
  v_entry_id bigint;
  v_receipt_no text;
  v_resolved_dept_id bigint;
  v_transfer_id bigint;
BEGIN
  IF p_payment_mode NOT IN ('cash', 'bank') THEN RAISE EXCEPTION 'invalid payment_mode'; END IF;
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN RAISE EXCEPTION 'amount must be positive'; END IF;
  IF p_receipt_path IS NULL OR length(trim(p_receipt_path)) = 0 THEN
    RAISE EXCEPTION 'receipt photo is required';
  END IF;
  IF p_payment_mode = 'bank' AND (p_bank_payment_type IS NULL OR length(trim(p_bank_payment_type)) = 0) THEN
    RAISE EXCEPTION 'payment type required for bank collections';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.income_types WHERE id = p_income_type_id AND active) THEN
    RAISE EXCEPTION 'income type not found or inactive';
  END IF;

  IF (p_department_id IS NULL) <> (p_expense_type_id IS NULL) THEN
    RAISE EXCEPTION 'department and expense type must be provided together';
  END IF;
  IF p_payment_mode = 'bank' AND p_department_id IS NULL THEN
    RAISE EXCEPTION 'department and expense type are required for bank collections';
  END IF;
  IF p_department_id IS NOT NULL THEN
    SELECT COALESCE(et.department_id, sd.department_id) INTO v_resolved_dept_id
    FROM public.expense_types et
    LEFT JOIN public.sub_departments sd ON sd.id = et.sub_department_id
    WHERE et.id = p_expense_type_id AND et.active;
    IF v_resolved_dept_id IS NULL OR v_resolved_dept_id <> p_department_id THEN
      RAISE EXCEPTION 'expense type does not belong to the selected department';
    END IF;
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

  -- Only cash physically sits with the collector — only cash moves the
  -- wallet (same rule as fn_wallet_collect).
  IF p_payment_mode = 'cash' THEN
    v_new_bal := v_wallet.balance_paise + p_amount_paise;
  ELSE
    v_new_bal := v_wallet.balance_paise;
  END IF;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

  -- Own mode letter ('O') rather than reusing event collections' C/B so
  -- Other Income receipts are their own recognizable series.
  v_receipt_no := fn_next_receipt_no(fn_indian_fy_code(COALESCE(p_entry_date, current_date)), 'O');

  INSERT INTO public.other_income_entries
    (income_type_id, amount_paise, payment_mode, bank_payment_type, description, entry_date, receipt_path, receipt_no, collected_by, department_id, expense_type_id)
  VALUES
    (p_income_type_id, p_amount_paise, p_payment_mode, p_bank_payment_type, p_description, COALESCE(p_entry_date, current_date), p_receipt_path, v_receipt_no, auth.uid(), p_department_id, p_expense_type_id)
  RETURNING id INTO v_entry_id;

  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status, payment_mode, bank_payment_type, received_image_path, received_at, receipt_no, collection_date)
  VALUES
    (v_wallet.id, 'credit', p_amount_paise, v_new_bal, p_description, 'other_income', v_entry_id::text, auth.uid(), 'completed', p_payment_mode, p_bank_payment_type, p_receipt_path, now(), v_receipt_no, COALESCE(p_entry_date, current_date))
  RETURNING id INTO v_tx_id;

  IF p_department_id IS NOT NULL THEN
    -- v_ledger (confirmed via pg_get_viewdef) gives a from_party_type='expense'
    -- row a NEGATIVE amount_paise -- a credit reducing that expense type's net
    -- spend, same as a vendor-deduction credit. to_party_type='expense' is the
    -- opposite: a positive row, i.e. an extra DEBIT. Income must be the credit
    -- side, so expense is 'from' here, not 'to'.
    INSERT INTO public.cost_transfers
      (amount_paise, from_party_type, from_expense_type_id, to_party_type, description, reason_note, effective_date, created_by, metadata, receipt_path)
    VALUES
      (p_amount_paise, 'expense', p_expense_type_id, 'external',
       'Other income: ' || p_description, 'Wallet > Collect > Other Income', COALESCE(p_entry_date, current_date), auth.uid(),
       jsonb_build_object('source', 'other_income', 'other_income_entry_id', v_entry_id), p_receipt_path)
    RETURNING id INTO v_transfer_id;

    PERFORM public._post_cost_transfer_ledgers(v_transfer_id);
  END IF;

  UPDATE public.other_income_entries SET wallet_tx_id = v_tx_id, cost_transfer_id = v_transfer_id WHERE id = v_entry_id;

  RETURN json_build_object(
    'wallet_tx_id', v_tx_id,
    'entry_id', v_entry_id,
    'receipt_no', v_receipt_no,
    'new_balance_paise', CASE WHEN public.fn_wallet_lock_visible(v_wallet.id) THEN v_new_bal ELSE NULL END,
    'cost_transfer_id', v_transfer_id
  );
END;
$function$;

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
    -- Only carry the receipt number on this row when there's no cash row to
    -- carry it instead -- never both (that's the uniqueness bug this
    -- migration fixes).
    INSERT INTO public.wallet_transactions
      (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status, payment_mode, received_image_path, received_at, receipt_no, collection_date)
    VALUES
      (v_wallet.id, 'credit', v_non_cash_paise, v_new_bal, p_description, 'restro_collection', v_entry_id::text, auth.uid(), 'completed', 'bank', p_receipt_path, now(),
       CASE WHEN v_cash_paise > 0 THEN NULL ELSE v_receipt_no END, p_collection_date)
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
    'new_balance_paise', CASE WHEN public.fn_wallet_lock_visible(v_wallet.id) THEN v_new_bal ELSE NULL END,
    'receipt_no', v_receipt_no
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_extra_plate_collect(p_event_id bigint, p_plates integer, p_payment_mode text, p_receipt_path text, p_notes text DEFAULT NULL::text, p_discount_paise bigint DEFAULT 0, p_plates_returned integer DEFAULT 0, p_payment_sub_mode text DEFAULT NULL::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_charge_paise      bigint;
  v_manual_rate_paise bigint;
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
  SELECT extra_plates_charge, manual_plate_rate_paise, event_name, COALESCE(total_plates, 0)
    INTO v_charge_paise, v_manual_rate_paise, v_event_name, v_quota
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

  -- A manual rate is the final chargeable per-plate figure, set specifically
  -- because the LMS-synced extra_plates_charge isn't trustworthy for this
  -- event -- it must win outright, not just when extra_plates_charge is
  -- empty (matching ExtraPlateCollect.jsx's hasManualRate precedence).
  v_rate_paise := CASE WHEN v_manual_rate_paise IS NOT NULL THEN v_manual_rate_paise ELSE COALESCE(v_charge_paise, 0) * 2 END;

  IF v_waste_only THEN
    v_total_paise      := 0;
    v_net_paise        := 0;
    v_ledger_amt_paise := 0;
  ELSE
    IF v_rate_paise IS NULL OR v_rate_paise <= 0 THEN
      RAISE EXCEPTION 'event % has no extra plate rate set on contract', p_event_id;
    END IF;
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
    'new_balance_paise',   CASE WHEN v_waste_only THEN NULL WHEN public.fn_wallet_lock_visible(v_wallet.id) THEN v_new_bal ELSE NULL END
  );
END $function$;

CREATE OR REPLACE FUNCTION public.fn_wallet_collect_cancel(p_txn_id uuid, p_reason text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_orig      public.wallet_transactions%rowtype;
  v_wallet    public.wallets%rowtype;
  v_new_bal   bigint;
  v_rev_tx_id uuid;
  v_rev_led_id bigint;
  v_ledger_amount_paise bigint;
  v_event_id  bigint;
  v_is_admin  boolean;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason required (min 3 chars)'; END IF;

  SELECT * INTO v_orig FROM public.wallet_transactions WHERE id = p_txn_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found'; END IF;
  IF v_orig.reference_type <> 'collection' THEN RAISE EXCEPTION 'only collection txns can be cancelled here'; END IF;
  IF v_orig.status = 'cancelled' THEN RAISE EXCEPTION 'already cancelled'; END IF;
  IF v_orig.cancel_wallet_tx_id IS NOT NULL THEN RAISE EXCEPTION 'already cancelled'; END IF;

  -- Permission: admin OR original collector (any time)
  v_is_admin := public.is_admin_user();
  IF NOT (v_is_admin OR v_orig.performed_by = auth.uid()) THEN
    RAISE EXCEPTION 'only admin or the original collector can cancel';
  END IF;

  v_event_id := v_orig.reference_id::bigint;

  -- Lock collector wallet
  SELECT * INTO v_wallet FROM public.wallets WHERE id = v_orig.wallet_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found'; END IF;

  -- Only cash was ever credited to the wallet — only cash reverses it back
  -- out. The collected cash is routinely transferred onward well before a
  -- cancel happens, so the balance here can legitimately be less than the
  -- original amount by now -- going negative just records that this
  -- person's wallet now owes that cash back, same as cancel_transfer and
  -- fn_extra_plate_cancel already allow.
  IF v_orig.payment_mode = 'cash' THEN
    v_new_bal := v_wallet.balance_paise - v_orig.amount_paise;
  ELSE
    v_new_bal := v_wallet.balance_paise;
  END IF;
  UPDATE public.wallets SET balance_paise = v_new_bal WHERE id = v_wallet.id;

  -- Reversing wallet_transaction (debit)
  INSERT INTO public.wallet_transactions
    (wallet_id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, status)
  VALUES
    (v_wallet.id, 'debit', v_orig.amount_paise, v_new_bal,
     'Cancel: ' || COALESCE(v_orig.description, 'collection') || ' — ' || p_reason,
     'collection_cancel', v_orig.id::text, auth.uid(), 'completed')
  RETURNING id INTO v_rev_tx_id;

  -- Reversing event_ledger (direction='out', mirror cash-halving rule from fn_wallet_collect)
  IF v_orig.payment_mode = 'cash' THEN
    v_ledger_amount_paise := v_orig.amount_paise / 10;
  ELSE
    v_ledger_amount_paise := v_orig.amount_paise;
  END IF;

  INSERT INTO public.event_ledger
    (event_id, entry_type, direction, payment_mode, amount_paise, reference_type, reference_id, description, created_by)
  VALUES
    (v_event_id, 'adjustment', 'out', v_orig.payment_mode, v_ledger_amount_paise,
     'wallet_transaction', v_rev_tx_id::text,
     'Cancel #' || COALESCE(v_orig.receipt_no, v_orig.id::text) || ': ' || p_reason,
     auth.uid())
  RETURNING id INTO v_rev_led_id;

  -- Mark original cancelled
  UPDATE public.wallet_transactions
  SET status              = 'cancelled',
      cancel_wallet_tx_id = v_rev_tx_id,
      cancel_ledger_id    = v_rev_led_id,
      cancelled_by        = auth.uid(),
      cancelled_at        = now(),
      cancelled_reason    = p_reason
  WHERE id = p_txn_id;

  RETURN json_build_object(
    'cancel_wallet_tx_id', v_rev_tx_id,
    'cancel_ledger_id',    v_rev_led_id,
    'new_balance_paise',   CASE WHEN public.fn_wallet_lock_visible(v_wallet.id) THEN v_new_bal ELSE NULL END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_wallet_collect_other_income_cancel(p_txn_id uuid, p_reason text)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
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
  IF NOT (v_is_admin OR v_orig.performed_by = auth.uid()) THEN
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
$function$;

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
  v_wallet_id bigint;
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
$function$;

NOTIFY pgrst, 'reload schema';
