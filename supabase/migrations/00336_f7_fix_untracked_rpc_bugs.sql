-- Security review follow-up (F7): 22 client-called RPCs had zero tracked
-- migration definition, so they'd never been reviewed. Their live bodies were
-- pulled via pg_get_functiondef() and audited. This fixes the real bugs found
-- and tightens grants on the rest; every CREATE OR REPLACE below is byte-for-
-- byte identical to the live definition except the one change noted above it.

-- _provision_profile_from_approved(p_uid uuid, p_email text) takes p_uid as a
-- raw, caller-supplied argument -- it is never checked against auth.uid(),
-- and the function is granted directly to anon. Its only legitimate callers
-- are ensure_profile() (derives v_uid from auth.uid() itself) and the
-- handle_new_user() AFTER INSERT trigger (derives it from NEW.id) -- both
-- already SECURITY DEFINER, so revoking this function's own grants does not
-- affect their internal calls to it at all.
--
-- Without this, anyone holding the public anon key (no login required) can
-- call this function directly with an arbitrary p_uid (e.g. their own real
-- auth.uid() from any session they control) and the email address of any
-- admin-approved-but-not-yet-claimed invite (approved_emails), and receive a
-- fully provisioned profile -- with that invite's role, permissions, venue
-- and department scopes -- bound to their own uid, without ever needing
-- control of that invite's inbox. This fully defeats the approved_emails
-- allowlist and is the single most severe finding of this review.
REVOKE EXECUTE ON FUNCTION public._provision_profile_from_approved(uuid, text) FROM PUBLIC, anon, authenticated;

-- acknowledge_receipt(p_req_item_id bigint, p_user_id uuid) had no check at
-- all: p_user_id is caller-supplied and written straight into
-- acknowledged_by. Anyone (anon included -- direct grant) could call this to
-- flip any dispatched requisition item to 'fulfilled' while attributing the
-- acknowledgement to an arbitrary other user. Every real call site
-- (Requisitions.jsx) always passes the caller's own profile.id, so require
-- that here too.
CREATE OR REPLACE FUNCTION public.acknowledge_receipt(p_req_item_id bigint, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item requisition_items%ROWTYPE;
BEGIN
  IF p_user_id IS DISTINCT FROM auth.uid() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'p_user_id must match the authenticated caller');
  END IF;

  SELECT * INTO v_item FROM requisition_items WHERE id = p_req_item_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Item not found'); END IF;
  IF v_item.item_status != 'dispatched' THEN RETURN jsonb_build_object('ok', false, 'error', 'Not in dispatched state'); END IF;

  UPDATE requisition_items SET
    item_status = 'fulfilled', acknowledged_by = p_user_id, acknowledged_at = now()
  WHERE id = p_req_item_id;

  RETURN jsonb_build_object('ok', true);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.acknowledge_receipt(bigint, uuid) FROM anon;

-- issue_from_stock(p_req_item_id bigint, p_dispatched_by uuid, p_note text)
-- had no check at all -- no role check, and p_dispatched_by (also
-- caller-supplied) was written straight into dispatched_by. Anyone (anon
-- included -- direct grant) could call this to decrement real stock
-- quantities and dispatch arbitrary requisition items while impersonating
-- any other user as the dispatcher. Its only real call site
-- (Requisitions.jsx, inside the admin-approve flow) is gated client-side on
-- 'procurement.requisitions.admin_approve'; mirror that gate here, and
-- require the dispatcher to be the caller.
CREATE OR REPLACE FUNCTION public.issue_from_stock(p_req_item_id bigint, p_dispatched_by uuid, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_item record;
  v_source text;
  v_current_qty numeric;
BEGIN
  IF NOT public.user_can('procurement.requisitions.admin_approve') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Not authorized');
  END IF;
  IF p_dispatched_by IS DISTINCT FROM auth.uid() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'p_dispatched_by must match the authenticated caller');
  END IF;

  SELECT ri.id, ri.item_id, ri.qty, ri._source, ri.item_status
  INTO v_item
  FROM requisition_items ri
  WHERE ri.id = p_req_item_id;

  IF v_item IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Item not found');
  END IF;

  IF v_item.item_status IN ('fulfilled', 'dispatched') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Already processed');
  END IF;

  v_source := COALESCE(v_item._source, 'inventory');

  -- Check and deduct stock
  IF v_source = 'catering_store' THEN
    SELECT qty INTO v_current_qty FROM catering_store WHERE id = v_item.item_id;
    IF v_current_qty IS NULL OR v_current_qty < v_item.qty THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Insufficient stock');
    END IF;
    UPDATE catering_store SET qty = qty - v_item.qty WHERE id = v_item.item_id;
  ELSE
    SELECT qty INTO v_current_qty FROM inventory WHERE id = v_item.item_id;
    IF v_current_qty IS NULL OR v_current_qty < v_item.qty THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Insufficient stock');
    END IF;
    UPDATE inventory SET qty = qty - v_item.qty WHERE id = v_item.item_id;
  END IF;

  -- Set dispatched (not fulfilled) — requester must confirm
  UPDATE requisition_items SET
    item_status = 'dispatched',
    fulfillment_type = 'stock',
    dispatched_by = p_dispatched_by,
    dispatched_at = NOW(),
    dispatched_note = p_note
  WHERE id = p_req_item_id;

  RETURN jsonb_build_object('ok', true);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.issue_from_stock(bigint, uuid, text) FROM anon;

-- attach_expense_receipts: same NULL-identity-bypass bug class fixed
-- elsewhere this review (migrations 00332/00334) -- `<>` instead of
-- `IS DISTINCT FROM` lets an anon-key caller (auth.uid() NULL) through,
-- since `v_owner <> NULL` is NULL and a NULL plpgsql IF-condition skips the
-- RAISE. Anon is granted directly, so this let anyone overwrite any
-- expense's receipts with arbitrary attacker-chosen storage paths.
CREATE OR REPLACE FUNCTION public.attach_expense_receipts(p_expense_id integer, p_paths text[])
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner uuid;
BEGIN
  IF p_paths IS NULL OR array_length(p_paths, 1) IS NULL THEN
    RAISE EXCEPTION 'No paths provided';
  END IF;

  SELECT user_id INTO v_owner FROM public.expenses WHERE id = p_expense_id;
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;

  IF v_owner IS DISTINCT FROM auth.uid()
     AND NOT public.user_can('finance.expenses.approve') THEN
    RAISE EXCEPTION 'Not authorized to attach receipts to this expense';
  END IF;

  UPDATE public.expenses
     SET receipt_paths = p_paths,
         receipt_path  = p_paths[1]
   WHERE id = p_expense_id;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.attach_expense_receipts(integer, text[]) FROM anon;

-- list_pending_expense_receipts: a UNION ALL structure bug, not a
-- NULL-propagation one. The first branch (`WHERE NOT is_receiver()`) only
-- ever contributes a synthetic all-NULL placeholder row; the second branch,
-- which actually returns the real pending-receipt data (descriptions,
-- submitter names, amounts, search text), never referenced is_receiver() at
-- all -- so it ran, and returned real data, unconditionally for any caller,
-- anon included (direct grant). Fix: gate the real branch on is_receiver()
-- too, defensively wrapped in COALESCE the same way the other two
-- is_receiver()-gated functions below now are.
CREATE OR REPLACE FUNCTION public.list_pending_expense_receipts(p_limit integer DEFAULT 20, p_offset integer DEFAULT 0, p_search text DEFAULT NULL::text, p_submitter_id uuid DEFAULT NULL::uuid, p_date_from date DEFAULT NULL::date, p_date_to date DEFAULT NULL::date, p_match_state text DEFAULT NULL::text)
 RETURNS TABLE(id integer, receipt_index integer, item_receipt jsonb, line_amount_paise bigint, amount_paise bigint, tax_paise bigint, expense_date date, description text, created_at timestamp with time zone, submitter_name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT NULL::integer, NULL::integer, NULL::jsonb, NULL::bigint, NULL::bigint,
         NULL::bigint, NULL::date, NULL::text, NULL::timestamptz, NULL::text
  WHERE NOT COALESCE(is_receiver(), false)
  UNION ALL
  (
    WITH raw AS (
      -- Plural array shape
      SELECT
        e.id,
        (ord.i - 1)::integer                                    AS receipt_index,
        ord.ir                                                   AS item_receipt,
        COALESCE((ord.ir->>'line_total_paise')::bigint, 0)       AS line_amount_paise,
        e.amount_paise::bigint                                   AS amount_paise,
        COALESCE(e.tax_paise, 0)::bigint                         AS tax_paise,
        e.expense_date,
        e.description,
        e.created_at,
        e.user_id,
        p.name                                                   AS submitter_name
      FROM expenses e
      LEFT JOIN profiles p ON p.id = e.user_id
      CROSS JOIN LATERAL jsonb_array_elements(e.metadata->'item_receipts')
                         WITH ORDINALITY AS ord(ir, i)
      WHERE e.item_receipt_status = 'pending'
        AND jsonb_typeof(e.metadata->'item_receipts') = 'array'
        AND (ord.ir->>'resulting_item_id') IS NULL
        AND (ord.ir->>'cancel_reason')     IS NULL
      UNION ALL
      -- Legacy singular shape
      SELECT
        e.id,
        0                                                        AS receipt_index,
        e.metadata->'item_receipt'                               AS item_receipt,
        e.amount_paise::bigint                                   AS line_amount_paise,
        e.amount_paise::bigint                                   AS amount_paise,
        COALESCE(e.tax_paise, 0)::bigint                         AS tax_paise,
        e.expense_date,
        e.description,
        e.created_at,
        e.user_id,
        p.name                                                   AS submitter_name
      FROM expenses e
      LEFT JOIN profiles p ON p.id = e.user_id
      WHERE e.item_receipt_status = 'pending'
        AND jsonb_typeof(e.metadata->'item_receipts') IS DISTINCT FROM 'array'
        AND (e.metadata ? 'item_receipt')
        AND (e.metadata->'item_receipt'->>'resulting_item_id') IS NULL
        AND (e.metadata->'item_receipt'->>'cancel_reason')     IS NULL
    )
    SELECT id, receipt_index, item_receipt, line_amount_paise, amount_paise,
           tax_paise, expense_date, description, created_at, submitter_name
    FROM raw
    WHERE
      COALESCE(is_receiver(), false)
      AND (p_submitter_id IS NULL OR user_id = p_submitter_id)
      AND (p_date_from IS NULL OR expense_date >= p_date_from)
      AND (p_date_to   IS NULL OR expense_date <= p_date_to)
      AND (p_search IS NULL OR p_search = '' OR
           (item_receipt->>'query') ILIKE '%' || p_search || '%' OR
           (item_receipt->>'notes') ILIKE '%' || p_search || '%' OR
           description              ILIKE '%' || p_search || '%' OR
           submitter_name           ILIKE '%' || p_search || '%')
      AND (p_match_state IS NULL OR p_match_state = '' OR
           (p_match_state = 'matched' AND (item_receipt->>'matched_item_id') IS NOT NULL) OR
           (p_match_state = 'new'     AND (item_receipt->>'matched_item_id') IS NULL))
    ORDER BY created_at DESC
    LIMIT  p_limit
    OFFSET p_offset
  );
$function$;
REVOKE EXECUTE ON FUNCTION public.list_pending_expense_receipts(integer, integer, text, uuid, date, date, text) FROM anon;

-- count_pending_expense_receipts: `IF NOT is_receiver() THEN RETURN 0`
-- fails open if is_receiver() ever returns NULL for a caller with no
-- matching profile row (its own body is untracked, so this can't be
-- statically ruled out) -- a NULL plpgsql IF-condition skips the RETURN 0
-- and falls through to the real, unguarded count. Wrap defensively.
CREATE OR REPLACE FUNCTION public.count_pending_expense_receipts()
 RETURNS bigint
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_array_count    bigint;
  v_singular_count bigint;
BEGIN
  IF NOT COALESCE(is_receiver(), false) THEN RETURN 0; END IF;

  -- Plural array — one row per pending item
  SELECT COUNT(*) INTO v_array_count
  FROM expenses e
  CROSS JOIN LATERAL jsonb_array_elements(e.metadata->'item_receipts') AS ir
  WHERE e.item_receipt_status = 'pending'
    AND jsonb_typeof(e.metadata->'item_receipts') = 'array'
    AND (ir->>'resulting_item_id') IS NULL
    AND (ir->>'cancel_reason')     IS NULL;

  -- Legacy singular — one row per pending expense
  SELECT COUNT(*) INTO v_singular_count
  FROM expenses e
  WHERE e.item_receipt_status = 'pending'
    AND jsonb_typeof(e.metadata->'item_receipts') IS DISTINCT FROM 'array'
    AND (e.metadata ? 'item_receipt')
    AND (e.metadata->'item_receipt'->>'resulting_item_id') IS NULL
    AND (e.metadata->'item_receipt'->>'cancel_reason')     IS NULL;

  RETURN COALESCE(v_array_count, 0) + COALESCE(v_singular_count, 0);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.count_pending_expense_receipts() FROM anon;

-- cancel_expense_item_receipt: same is_receiver()-NULL-propagation concern,
-- via a `raise exception` guard this time -- same defensive wrap.
CREATE OR REPLACE FUNCTION public.cancel_expense_item_receipt(p_expense_id bigint, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_meta jsonb;
  v_uid uuid := auth.uid();
begin
  if not coalesce(public.is_receiver(), false) then
    raise exception 'Insufficient permissions to cancel item receipt';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'Cancel reason is required';
  end if;

  select coalesce(metadata, '{}'::jsonb)
    into v_meta
    from public.expenses
    where id = p_expense_id and item_receipt_status = 'pending'
    for update;
  if not found then
    raise exception 'Expense % is not a pending item receipt', p_expense_id;
  end if;

  v_meta := v_meta || jsonb_build_object(
    'item_receipt',
    coalesce(v_meta->'item_receipt', '{}'::jsonb) || jsonb_build_object(
      'cancel_reason', trim(p_reason),
      'cancelled_by', v_uid,
      'cancelled_at', now()
    )
  );

  update public.expenses
    set item_receipt_status = 'cancelled',
        metadata = v_meta
    where id = p_expense_id;
end;
$function$;
REVOKE EXECUTE ON FUNCTION public.cancel_expense_item_receipt(bigint, text) FROM anon;

-- record_po_purchase had no role check beyond "is logged in": any
-- authenticated user, regardless of role, could mark any pending PO item as
-- purchased with an arbitrary cost, which (via auto_expense_from_purchase_trg)
-- auto-creates an expense and debits the caller's own wallet. The real gate
-- (Purchase.jsx's PoDetail: `isPurchaser = po.assigned_to === profile?.id`,
-- `canPurchase = isPurchaser && po.status === 'confirmed'`) is ownership of
-- the PO, not a standalone permission -- confirmed against the authoritative
-- model already applied to purchase_order_items RLS in migration 00280
-- (admin/auditor, or the PO's own assigned_to). Mirror that here.
CREATE OR REPLACE FUNCTION public.record_po_purchase(p_po_item_id uuid, p_actual_qty numeric, p_actual_cost_paise integer, p_receipt_path text DEFAULT NULL::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_po_item public.purchase_order_items%ROWTYPE;
  v_expense_id integer;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  -- Lock + load PO item
  SELECT * INTO v_po_item FROM public.purchase_order_items
    WHERE id = p_po_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PO item % not found', p_po_item_id;
  END IF;
  IF v_po_item.status <> 'pending' THEN
    RAISE EXCEPTION 'PO item % not pending (current: %)', p_po_item_id, v_po_item.status;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.purchase_orders po
    WHERE po.id = v_po_item.po_id
      AND (public.user_role() = ANY(ARRAY['admin','auditor']) OR po.assigned_to = v_user_id)
  ) THEN
    RAISE EXCEPTION 'Not permitted to record purchases for this PO';
  END IF;

  -- Update PO item → purchased.
  -- BEFORE trigger auto_expense_from_purchase_trg fires:
  --   • resolves expense_type_id (POI value → category default)
  --   • creates expenses row + expense_allocations (venue-qty split)
  --   • sets NEW.expense_id
  -- RETURNING picks up the trigger-set expense_id.
  UPDATE public.purchase_order_items
  SET actual_qty = p_actual_qty,
      actual_cost_paise = p_actual_cost_paise,
      purchased_by = v_user_id,
      purchased_at = now(),
      status = 'purchased',
      receipt_path = COALESCE(p_receipt_path, receipt_path)
  WHERE id = p_po_item_id
  RETURNING expense_id INTO v_expense_id;

  -- Wallet debit (integer → bigint promotion is safe)
  IF p_actual_cost_paise > 0 THEN
    PERFORM public.wallet_self_debit(
      p_amount_paise := p_actual_cost_paise::bigint,
      p_description := 'Purchase: ' || COALESCE(initcap(v_po_item.item_name), 'PO Item'),
      p_ref_type    := 'purchase_order',
      p_ref_id      := p_po_item_id::text
    );
  END IF;

  RETURN v_expense_id;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.record_po_purchase(uuid, numeric, integer, text) FROM anon;

-- Read-only lookups with no permission check, granted directly to anon.
-- Low sensitivity (names/departments/counts, no financial/contact data) but
-- technically reachable with zero session. Revoke anon only, same as the
-- Group A pattern used for similar lookups in 00330 -- every real caller is
-- logged-in app code, so `authenticated` stays untouched.
REVOKE EXECUTE ON FUNCTION public.get_all_profile_names() FROM anon;
REVOKE EXECUTE ON FUNCTION public.get_profile_names(uuid[]) FROM anon;
REVOKE EXECUTE ON FUNCTION public.get_pending_venue_counts() FROM anon;
REVOKE EXECUTE ON FUNCTION public.get_profiles_with_dept() FROM anon;
REVOKE EXECUTE ON FUNCTION public.get_transfer_users() FROM anon;
REVOKE EXECUTE ON FUNCTION public.has_req_dept_approvers(uuid) FROM anon;
