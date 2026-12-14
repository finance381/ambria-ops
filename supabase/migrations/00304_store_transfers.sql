-- Store Transfer: one venue's store (the receiver, e.g. ARC) requests stock
-- items from another venue's store (the sender, e.g. PA). Modelled as an
-- internal purchase, priced at the item's last purchase rate
-- (fn_item_latest_rate, same figure the Inventory Ledger/Store Requisition's
-- "Last: ₹X" already shows): fulfilling moves the item's real per-venue
-- stock (venue_allocations/cs_venue_allocations) and posts a credit to the
-- sender venue's Expense Ledger and a debit to the receiver venue's, via two
-- new v_ledger branches. Not built on top of cost_transfers (CostTransfers.jsx)
-- -- that table has no venue column, no item lines, posts on insert with no
-- pending state, and its edit RPC rejects a same-type from/to. Follows the
-- 00166 pattern instead: a feature's own table, read into v_ledger as its
-- own branch.
CREATE TABLE public.store_transfers (
  id bigserial PRIMARY KEY,
  transfer_no text,
  from_venue_id integer NOT NULL REFERENCES public.venues(id),   -- sender: credited
  to_venue_id   integer NOT NULL REFERENCES public.venues(id),   -- receiver: debited
  transfer_date date NOT NULL DEFAULT CURRENT_DATE,              -- the date the request is for (display/filter only)
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'fulfilled', 'rejected', 'cancelled', 'reversed')),
  total_paise bigint NOT NULL DEFAULT 0,
  remarks text,
  requested_by uuid REFERENCES public.profiles(id) DEFAULT auth.uid(),
  requested_at timestamptz NOT NULL DEFAULT now(),
  fulfilled_by uuid REFERENCES public.profiles(id),
  fulfilled_at timestamptz,
  posted_on date,                                                -- ledger date of the original credit/debit pair
  closed_by uuid REFERENCES public.profiles(id),                 -- reject / cancel
  closed_at timestamptz,
  close_reason text,
  reversed_by uuid REFERENCES public.profiles(id),
  reversed_at timestamptz,
  reversed_on date,                                              -- ledger date of the inverse pair
  reverse_reason text,
  CONSTRAINT store_transfers_distinct_venues CHECK (from_venue_id <> to_venue_id)
);
CREATE INDEX idx_store_transfers_status ON public.store_transfers (status);
CREATE INDEX idx_store_transfers_from ON public.store_transfers (from_venue_id);
CREATE INDEX idx_store_transfers_to ON public.store_transfers (to_venue_id);

CREATE TABLE public.store_transfer_items (
  id bigserial PRIMARY KEY,
  store_transfer_id bigint NOT NULL REFERENCES public.store_transfers(id) ON DELETE CASCADE,
  item_source text NOT NULL CHECK (item_source IN ('inventory', 'catering_store')),
  item_id bigint NOT NULL,         -- no FK: points into either item table (same convention as store_requisition_items, 00073)
  item_name text NOT NULL,         -- snapshot, taken server-side
  unit text NOT NULL,              -- snapshot
  department_id bigint REFERENCES public.departments(id),  -- snapshot of item's category -> sub_department -> department
  qty numeric NOT NULL CHECK (qty > 0),
  rate_paise bigint NOT NULL CHECK (rate_paise > 0),
  rate_source text NOT NULL CHECK (rate_source IN ('last_purchase', 'catalog', 'manual')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  sort_order int NOT NULL DEFAULT 0
);
CREATE INDEX idx_store_transfer_items_transfer ON public.store_transfer_items (store_transfer_id);

ALTER TABLE public.store_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_transfer_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS st_select ON public.store_transfers;
CREATE POLICY st_select ON public.store_transfers FOR SELECT USING (user_can('procurement.store_transfers'));
DROP POLICY IF EXISTS st_items_select ON public.store_transfer_items;
CREATE POLICY st_items_select ON public.store_transfer_items FOR SELECT USING (user_can('procurement.store_transfers'));
-- All writes go through the SECURITY DEFINER RPCs below (00258 precedent).
REVOKE INSERT, UPDATE, DELETE ON public.store_transfers, public.store_transfer_items FROM authenticated, anon;

-- Realtime, for the list screen's useRealtime(['store_transfers']) -- guarded
-- so this is a no-op if the publication is already FOR ALL TABLES or the
-- table's already in it.
DO $rt$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime' AND NOT puballtables)
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'store_transfers') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.store_transfers;
  END IF;
END
$rt$;

-- Moves qty of one item between two venues' allocations. Internal only
-- (EXECUTE revoked below) -- callable only from the RPCs in this file, never
-- directly through PostgREST.
--
-- check_allocation_sum()/check_cs_allocation_sum() (pre-existing triggers,
-- not in any tracked migration) block an INSERT/UPDATE that would push the
-- SUM of an item's allocations, across every venue, above that item's own
-- catalog qty. Decrementing the sender first and only then incrementing the
-- receiver keeps that running sum at or below where it started at every
-- intermediate step; doing it the other way round would trip the guard the
-- moment the receiver's row is credited, before the sender's is ever debited.
--
-- A row that reaches 0 is deleted rather than left at qty=0, since both
-- venue_allocations and cs_venue_allocations have no CHECK allowing a zero
-- row to sit there (venue_allocations.qty is CHECK (qty > 0); the catering
-- twin follows the same convention) -- DELETE doesn't fire either guard
-- trigger (BEFORE INSERT OR UPDATE only), so draining a row to exactly zero
-- and removing it is always safe.
CREATE OR REPLACE FUNCTION public._store_transfer_move_alloc(
  p_source text, p_item_id bigint, p_item_name text,
  p_from_venue integer, p_to_venue integer, p_qty numeric)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_avail numeric;
  v_left numeric := p_qty;
  r record;
  v_match_id bigint;
  v_match_qty numeric;
  v_code text;
BEGIN
  IF p_source = 'inventory' THEN
    IF p_qty <> trunc(p_qty) THEN
      RAISE EXCEPTION '% must be transferred in whole numbers', p_item_name;
    END IF;

    PERFORM 1 FROM public.venue_allocations WHERE item_id = p_item_id AND venue_id = p_from_venue FOR UPDATE;
    SELECT COALESCE(sum(qty), 0) INTO v_avail FROM public.venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_from_venue;
    IF v_avail < p_qty THEN
      SELECT code INTO v_code FROM public.venues WHERE id = p_from_venue;
      RAISE EXCEPTION 'Only % of % available at %', v_avail, p_item_name, COALESCE(v_code, 'sending venue');
    END IF;

    -- Drain the sender's rows, venue-level row first (venue-level only --
    -- no sub_venue_id/sub_department_id targeting on a transfer line).
    FOR r IN SELECT id, qty FROM public.venue_allocations
              WHERE item_id = p_item_id AND venue_id = p_from_venue
              ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
    LOOP
      EXIT WHEN v_left <= 0;
      IF r.qty <= v_left THEN
        DELETE FROM public.venue_allocations WHERE id = r.id;
        v_left := v_left - r.qty;
      ELSE
        UPDATE public.venue_allocations SET qty = r.qty - v_left::integer WHERE id = r.id;
        v_left := 0;
      END IF;
    END LOOP;

    -- Land on the receiver's venue-level row (same match/insert shape as
    -- fn_merge_inventory_item, 00181).
    SELECT id, qty INTO v_match_id, v_match_qty FROM public.venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_to_venue
       AND sub_venue_id IS NULL AND sub_department_id IS NULL
     ORDER BY id LIMIT 1 FOR UPDATE;
    IF v_match_id IS NOT NULL THEN
      UPDATE public.venue_allocations SET qty = v_match_qty::integer + p_qty::integer WHERE id = v_match_id;
    ELSE
      INSERT INTO public.venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
      VALUES (p_item_id, p_to_venue, NULL, NULL, p_qty::integer);
    END IF;

  ELSIF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.cs_venue_allocations WHERE item_id = p_item_id AND venue_id = p_from_venue FOR UPDATE;
    SELECT COALESCE(sum(qty), 0) INTO v_avail FROM public.cs_venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_from_venue;
    IF v_avail < p_qty THEN
      SELECT code INTO v_code FROM public.venues WHERE id = p_from_venue;
      RAISE EXCEPTION 'Only % of % available at %', v_avail, p_item_name, COALESCE(v_code, 'sending venue');
    END IF;

    FOR r IN SELECT id, qty FROM public.cs_venue_allocations
              WHERE item_id = p_item_id AND venue_id = p_from_venue
              ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
    LOOP
      EXIT WHEN v_left <= 0;
      IF r.qty <= v_left THEN
        DELETE FROM public.cs_venue_allocations WHERE id = r.id;
        v_left := v_left - r.qty;
      ELSE
        UPDATE public.cs_venue_allocations SET qty = r.qty - v_left WHERE id = r.id;
        v_left := 0;
      END IF;
    END LOOP;

    SELECT id, qty INTO v_match_id, v_match_qty FROM public.cs_venue_allocations
     WHERE item_id = p_item_id AND venue_id = p_to_venue
       AND sub_venue_id IS NULL AND sub_department_id IS NULL
     ORDER BY id LIMIT 1 FOR UPDATE;
    IF v_match_id IS NOT NULL THEN
      UPDATE public.cs_venue_allocations SET qty = v_match_qty + p_qty WHERE id = v_match_id;
    ELSE
      INSERT INTO public.cs_venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
      VALUES (p_item_id, p_to_venue, NULL, NULL, p_qty);
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown item_source %', p_source;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._store_transfer_move_alloc(text, bigint, text, integer, integer, numeric) FROM PUBLIC, authenticated, anon;

-- Creates a 'requested' transfer. Snapshots item name/unit/department
-- server-side (never trusts a client-sent name/unit); resolves each line's
-- rate (manual override if the client sent one, else fn_item_latest_rate,
-- else the catalog rate_paise -- blocked if none resolve). Does NOT check
-- stock availability here -- stock can change between request and fulfil;
-- that's enforced at fulfil time instead, against the real current numbers.
CREATE OR REPLACE FUNCTION public.rpc_request_store_transfer(
  p_from_venue_id integer, p_to_venue_id integer, p_items jsonb,
  p_transfer_date date DEFAULT NULL, p_transfer_no text DEFAULT NULL, p_remarks text DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_id bigint;
  v_it jsonb;
  v_total bigint := 0;
  v_sort int := 0;
  v_source text;
  v_item_id bigint;
  v_qty numeric;
  v_name text;
  v_unit text;
  v_cat_id integer;
  v_dept bigint;
  v_catalog_rate bigint;
  v_rate bigint;
  v_src text;
  v_amount bigint;
  v_seen text[] := '{}';
  v_key text;
BEGIN
  IF NOT user_can('procurement.store_transfers') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF p_from_venue_id = p_to_venue_id THEN
    RAISE EXCEPTION 'From and To venue must be different';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_from_venue_id AND active) THEN
    RAISE EXCEPTION 'Sending venue not found or inactive';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_to_venue_id AND active) THEN
    RAISE EXCEPTION 'Receiving venue not found or inactive';
  END IF;
  IF jsonb_array_length(COALESCE(p_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Add at least one item';
  END IF;

  INSERT INTO public.store_transfers (from_venue_id, to_venue_id, transfer_date, transfer_no, remarks, requested_by)
  VALUES (p_from_venue_id, p_to_venue_id, COALESCE(p_transfer_date, (now() AT TIME ZONE 'Asia/Kolkata')::date), NULLIF(trim(p_transfer_no), ''), NULLIF(trim(p_remarks), ''), auth.uid())
  RETURNING id INTO v_id;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_source := v_it->>'item_source';
    v_item_id := (v_it->>'item_id')::bigint;
    v_qty := (v_it->>'qty')::numeric;
    IF v_source NOT IN ('inventory', 'catering_store') THEN
      RAISE EXCEPTION 'Unknown item_source %', v_source;
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Quantity must be greater than zero';
    END IF;

    IF v_source = 'catering_store' THEN
      SELECT name, unit, category_id, rate_paise INTO v_name, v_unit, v_cat_id, v_catalog_rate
      FROM public.catering_store_items WHERE id = v_item_id;
    ELSE
      SELECT name, unit, category_id, rate_paise INTO v_name, v_unit, v_cat_id, v_catalog_rate
      FROM public.inventory_items WHERE id = v_item_id;
    END IF;
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'Item not found';
    END IF;

    v_key := v_source || '|' || v_item_id;
    IF v_key = ANY(v_seen) THEN
      RAISE EXCEPTION '% is listed twice', v_name;
    END IF;
    v_seen := v_seen || v_key;

    v_dept := NULL;
    IF v_cat_id IS NOT NULL THEN
      SELECT sd.department_id::bigint INTO v_dept
      FROM public.categories c
      JOIN public.sub_departments sd ON sd.id = c.sub_department_id
      WHERE c.id = v_cat_id;
    END IF;

    v_rate := NULLIF(v_it->>'rate_paise', '')::bigint;
    IF v_rate IS NOT NULL THEN
      v_src := 'manual';
    ELSE
      v_rate := public.fn_item_latest_rate(v_item_id, v_source);
      IF v_rate IS NOT NULL THEN
        v_src := 'last_purchase';
      ELSE
        v_rate := v_catalog_rate;
        v_src := 'catalog';
      END IF;
    END IF;
    IF v_rate IS NULL OR v_rate <= 0 THEN
      RAISE EXCEPTION 'No purchase rate for % -- enter a rate', v_name;
    END IF;

    IF v_source = 'inventory' AND v_qty <> trunc(v_qty) THEN
      RAISE EXCEPTION '% must be transferred in whole numbers', v_name;
    END IF;

    v_sort := v_sort + 1;
    v_amount := ROUND(v_qty * v_rate);
    INSERT INTO public.store_transfer_items
      (store_transfer_id, item_source, item_id, item_name, unit, department_id, qty, rate_paise, rate_source, amount_paise, sort_order)
    VALUES (v_id, v_source, v_item_id, v_name, v_unit, v_dept, v_qty, v_rate, v_src, v_amount, v_sort);
    v_total := v_total + v_amount;
  END LOOP;

  UPDATE public.store_transfers SET total_paise = v_total WHERE id = v_id;

  RETURN v_id;
END;
$function$;

-- Fulfils a 'requested' transfer: moves stock, then posts it to the ledger
-- by flipping status to 'fulfilled' (the two new v_ledger branches below are
-- scoped to that status). FOR UPDATE + the status check make a second
-- fulfil (or a fulfil racing a cancel/reject) a no-op error, never a double
-- stock move. The requester cannot fulfil their own request unless admin
-- (mirrors Purchase Requisitions' own rule, Requisitions.jsx).
CREATE OR REPLACE FUNCTION public.rpc_fulfil_store_transfer(p_id bigint)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_row record;
  v_line record;
BEGIN
  IF NOT user_can('procurement.store_transfers.fulfil') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

  SELECT * INTO v_row FROM public.store_transfers WHERE id = p_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Store transfer not found';
  END IF;
  IF v_row.status <> 'requested' THEN
    RAISE EXCEPTION 'Transfer is no longer awaiting fulfilment';
  END IF;
  IF v_row.requested_by = auth.uid() AND user_role() <> 'admin' THEN
    RAISE EXCEPTION 'You cannot fulfil your own request';
  END IF;

  FOR v_line IN SELECT * FROM public.store_transfer_items WHERE store_transfer_id = p_id ORDER BY sort_order LOOP
    PERFORM public._store_transfer_move_alloc(v_line.item_source, v_line.item_id, v_line.item_name, v_row.from_venue_id, v_row.to_venue_id, v_line.qty);
  END LOOP;

  UPDATE public.store_transfers
  SET status = 'fulfilled', fulfilled_by = auth.uid(), fulfilled_at = now(), posted_on = (now() AT TIME ZONE 'Asia/Kolkata')::date
  WHERE id = p_id;

  RETURN p_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_reject_store_transfer(p_id bigint, p_reason text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_status text;
BEGIN
  IF NOT user_can('procurement.store_transfers.fulfil') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF NULLIF(trim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;

  SELECT status INTO v_status FROM public.store_transfers WHERE id = p_id FOR UPDATE;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'Store transfer not found';
  END IF;
  IF v_status <> 'requested' THEN
    RAISE EXCEPTION 'Transfer is no longer awaiting fulfilment';
  END IF;

  UPDATE public.store_transfers
  SET status = 'rejected', closed_by = auth.uid(), closed_at = now(), close_reason = trim(p_reason)
  WHERE id = p_id;

  RETURN p_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_cancel_store_transfer(p_id bigint)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_row record;
BEGIN
  IF NOT user_can('procurement.store_transfers') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

  SELECT * INTO v_row FROM public.store_transfers WHERE id = p_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Store transfer not found';
  END IF;
  IF v_row.status <> 'requested' THEN
    RAISE EXCEPTION 'Transfer is no longer awaiting fulfilment';
  END IF;
  IF v_row.requested_by <> auth.uid() AND user_role() <> 'admin' THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

  UPDATE public.store_transfers
  SET status = 'cancelled', closed_by = auth.uid(), closed_at = now()
  WHERE id = p_id;

  RETURN p_id;
END;
$function$;

-- Reverses a 'fulfilled' transfer: moves the stock back (blocked, same as a
-- fulfil, if the receiver no longer holds enough), then flips to 'reversed',
-- which both removes the original pair from v_ledger's fulfilled-only
-- branches and brings in the inverse-pair branches below, dated
-- reversed_on -- the original pair stays in the ledger on posted_on, exactly
-- like a Cost Transfer reversal, so nothing already-posted (including a
-- Tally-marked row) is ever rewritten.
CREATE OR REPLACE FUNCTION public.rpc_reverse_store_transfer(p_id bigint, p_reason text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_row record;
  v_line record;
BEGIN
  IF NOT user_can('procurement.store_transfers.reverse') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF NULLIF(trim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;

  SELECT * INTO v_row FROM public.store_transfers WHERE id = p_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Store transfer not found';
  END IF;
  IF v_row.status <> 'fulfilled' THEN
    RAISE EXCEPTION 'Only a fulfilled transfer can be reversed';
  END IF;

  FOR v_line IN SELECT * FROM public.store_transfer_items WHERE store_transfer_id = p_id ORDER BY sort_order LOOP
    PERFORM public._store_transfer_move_alloc(v_line.item_source, v_line.item_id, v_line.item_name, v_row.to_venue_id, v_row.from_venue_id, v_line.qty);
  END LOOP;

  UPDATE public.store_transfers
  SET status = 'reversed', reversed_by = auth.uid(), reversed_at = now(),
      reversed_on = (now() AT TIME ZONE 'Asia/Kolkata')::date, reverse_reason = trim(p_reason)
  WHERE id = p_id;

  RETURN p_id;
END;
$function$;

-- v_ledger: the four existing branches, copied byte-for-byte from the live
-- definition (confirmed against pg_get_viewdef before writing this), each
-- gaining one trailing store_transfer_id column (CREATE OR REPLACE VIEW only
-- allows a new column at the end) -- plus four new branches for this
-- feature: a credit/debit pair for a fulfilled transfer's lines, and an
-- inverse credit/debit pair for a reversed one's. Column order/types match
-- the existing branches exactly (the 00264 -> 00268 type-mismatch lesson).
CREATE OR REPLACE VIEW public.v_ledger AS
 SELECT ea.id AS allocation_id,
    ea.expense_id,
    COALESCE(ea.department_id, et.department_id, sd.department_id::bigint) AS department_id,
    COALESCE(ea.expense_type_id, e.expense_type_id::bigint) AS expense_type_id,
    COALESCE(ea.expense_sub_type_id, e.expense_sub_type_id::bigint) AS expense_sub_type_id,
    ea.venue_id,
    ea.amount_paise,
    ea.remarks,
    e.expense_date,
    e.description,
    e.status,
    e.user_id,
    e.created_at,
        CASE
            WHEN e.status = 'acknowledged'::text THEN ea.amount_paise
            WHEN e.status = 'deducted'::text THEN ea.amount_paise - COALESCE(round(COALESCE(e.penalty_paise, 0)::numeric * ea.amount_paise::numeric / NULLIF(e.amount_paise, 0)::numeric)::bigint, 0::bigint)
            ELSE 0::bigint
        END AS committed_paise,
        CASE
            WHEN e.status = 'recorded'::text THEN ea.amount_paise
            ELSE 0::bigint
        END AS pending_paise,
    ea.source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM expense_allocations ea
     JOIN expenses e ON e.id = ea.expense_id
     LEFT JOIN expense_types et ON et.id = COALESCE(ea.expense_type_id, e.expense_type_id::bigint)
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
  WHERE e.deleted_at IS NULL
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    COALESCE(et.department_id, sd.department_id::bigint) AS department_id,
    ct.from_expense_type_id::bigint AS expense_type_id,
    ct.from_expense_sub_type_id::bigint AS expense_sub_type_id,
    NULL::integer AS venue_id,
    - ct.amount_paise AS amount_paise,
    ('Cost transfer #'::text || ct.id) || ' out'::text AS remarks,
    ct.effective_date AS expense_date,
    ct.description,
    'acknowledged'::text AS status,
    ct.created_by AS user_id,
    ct.created_at,
    - ct.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'cost_transfer'::text AS source,
    ct.receipt_path,
    ct.id AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM cost_transfers ct
     LEFT JOIN expense_types et ON et.id = ct.from_expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
  WHERE ct.from_party_type = 'expense'::text
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    COALESCE(et.department_id, sd.department_id::bigint) AS department_id,
    ct.to_expense_type_id::bigint AS expense_type_id,
    ct.to_expense_sub_type_id::bigint AS expense_sub_type_id,
    NULL::integer AS venue_id,
    ct.amount_paise,
    ('Cost transfer #'::text || ct.id) || ' in'::text AS remarks,
    ct.effective_date AS expense_date,
    ct.description,
    'acknowledged'::text AS status,
    ct.created_by AS user_id,
    ct.created_at,
    ct.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'cost_transfer'::text AS source,
    ct.receipt_path,
    ct.id AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM cost_transfers ct
     LEFT JOIN expense_types et ON et.id = ct.to_expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
  WHERE ct.to_party_type = 'expense'::text
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    COALESCE(et.department_id, sd.department_id::bigint) AS department_id,
    sea.expense_type_id,
    sea.expense_sub_type_id,
    NULL::integer AS venue_id,
    - sea.amount_paise AS amount_paise,
    COALESCE(NULLIF(sea.remarks, ''::text), ('Store Requisition #'::text || sr.id) || ' adjustment'::text) AS remarks,
    sr.date_from AS expense_date,
    'Store Requisition adjustment'::text AS description,
    'acknowledged'::text AS status,
    sr.created_by AS user_id,
    sea.created_at,
    - sea.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_req_adjustment'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM store_requisition_expense_adjustments sea
     JOIN store_requisition_dept_rows drow ON drow.id = sea.dept_row_id
     JOIN store_requisitions sr ON sr.id = drow.store_requisition_id
     LEFT JOIN expense_types et ON et.id = sea.expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    sti.department_id,
    NULL::bigint AS expense_type_id,
    NULL::bigint AS expense_sub_type_id,
    st.from_venue_id AS venue_id,
    - sti.amount_paise AS amount_paise,
    ((('Store transfer #'::text || st.id) || ' out to '::text) || COALESCE(tv.code, '?'::text)) AS remarks,
    st.posted_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.fulfilled_by AS user_id,
    st.fulfilled_at AS created_at,
    - sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
     LEFT JOIN venues tv ON tv.id = st.to_venue_id
  WHERE st.status IN ('fulfilled', 'reversed')
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    sti.department_id,
    NULL::bigint AS expense_type_id,
    NULL::bigint AS expense_sub_type_id,
    st.to_venue_id AS venue_id,
    sti.amount_paise,
    ((('Store transfer #'::text || st.id) || ' in from '::text) || COALESCE(fv.code, '?'::text)) AS remarks,
    st.posted_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.fulfilled_by AS user_id,
    st.fulfilled_at AS created_at,
    sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
     LEFT JOIN venues fv ON fv.id = st.from_venue_id
  WHERE st.status IN ('fulfilled', 'reversed')
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    sti.department_id,
    NULL::bigint AS expense_type_id,
    NULL::bigint AS expense_sub_type_id,
    st.from_venue_id AS venue_id,
    sti.amount_paise AS amount_paise,
    ('Store transfer #'::text || st.id) || ' reversal'::text AS remarks,
    st.reversed_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.reversed_by AS user_id,
    st.reversed_at AS created_at,
    sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
  WHERE st.status = 'reversed'
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    sti.department_id,
    NULL::bigint AS expense_type_id,
    NULL::bigint AS expense_sub_type_id,
    st.to_venue_id AS venue_id,
    - sti.amount_paise AS amount_paise,
    ('Store transfer #'::text || st.id) || ' reversal'::text AS remarks,
    st.reversed_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.reversed_by AS user_id,
    st.reversed_at AS created_at,
    - sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
  WHERE st.status = 'reversed';

NOTIFY pgrst, 'reload schema';
