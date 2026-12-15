-- Inventory Ledger, Stock summary: a new per-item, per-venue stock movement
-- ledger. The Inventory Ledger (InventoryLedger.jsx) today only shows
-- purchase history (v_item_purchase_history, 00297) plus the live mutable
-- qty column -- no movement out, no opening/closing balance, no venues.
--
-- v1 deliberately covers only three of the ~12 code paths that change
-- catalog qty today: Purchase receive (In), Store Requisition (Out) and
-- Store Transfer (both legs -- net-zero company-wide, but real per-venue).
-- Manual edits, merges, Purchase-Requisition "issue from stock", FnB event
-- close and "Receive as new" are out of scope for now and are NOT
-- instrumented -- there is deliberately no blanket trigger on catalog qty,
-- so the computed running balance will not always equal the live qty/
-- allocation figure. rpc_stock_summary therefore reports Computed, Live and
-- an Unreconciled difference side by side, rather than pretending the
-- computed figure is gospel. This is a stated limitation, not a bug.
--
-- Store Requisition gets its own venue (it has none today) so "In/Out per
-- venue" means something; its lines now also draw down that venue's real
-- allocations (venue_allocations/cs_venue_allocations), which Store
-- Requisition never touched before -- only the catalog qty. Because of
-- that, allocations have already drifted above the catalog qty for most
-- consumed items; a one-time drift fix below reconciles what it safely can
-- (section F), and an opening/balancing entry per item+venue (section G)
-- absorbs whatever's left, so computed == live for every item and venue
-- immediately after this migration runs.

-- ═══════════════════════════════════════════════════════════════════════
-- A. stock_movements -- one signed row per item, per venue, per movement.
-- ═══════════════════════════════════════════════════════════════════════
CREATE TABLE public.stock_movements (
  id bigserial PRIMARY KEY,
  item_source text NOT NULL CHECK (item_source IN ('inventory', 'catering_store')),
  item_id bigint NOT NULL,          -- no FK: points into either item table (store_requisition_items convention, 00073)
  venue_id integer REFERENCES public.venues(id),  -- NULL = Unassigned (a real bucket, not "unknown")
  movement_type text NOT NULL CHECK (movement_type IN ('opening', 'purchase', 'requisition', 'transfer')),
  leg text CHECK (leg IN ('in', 'out')),          -- transfer rows only
  is_reversal boolean NOT NULL DEFAULT false,
  qty numeric NOT NULL CHECK (qty <> 0),          -- signed, catalog unit: + in, - out
  business_date date NOT NULL,
  line_unit text,
  unit_mismatch boolean NOT NULL DEFAULT false,   -- true when the source document's own unit differs from the catalog unit
  counterparty_venue_id integer REFERENCES public.venues(id),  -- transfers: the other venue
  -- Typed, nullable source references -- one set per movement_type. A
  -- future movement_type adds its own columns here rather than reworking
  -- these (additive, per the v1-scope decision above).
  po_item_id uuid,
  expense_id bigint,
  expense_line_idx integer,
  store_requisition_id bigint REFERENCES public.store_requisitions(id) ON DELETE CASCADE,
  store_requisition_item_id bigint,
  store_transfer_id bigint REFERENCES public.store_transfers(id),
  store_transfer_item_id bigint,
  is_backfill boolean NOT NULL DEFAULT false,
  note text,
  created_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sm_transfer_leg CHECK ((movement_type = 'transfer') = (leg IS NOT NULL))
);
CREATE INDEX idx_stock_movements_item_venue_date ON public.stock_movements (item_source, item_id, venue_id, business_date);
CREATE INDEX idx_stock_movements_date ON public.stock_movements (business_date);
CREATE INDEX idx_stock_movements_req ON public.stock_movements (store_requisition_id);
CREATE INDEX idx_stock_movements_transfer ON public.stock_movements (store_transfer_id);

-- Stops the same source document posting twice (a retried trigger fire, a
-- re-run migration, a double-click). NULLs never conflict with each other in
-- a unique index, so a PO-sourced row (expense_id NULL) never collides with
-- an expense-sourced row (po_item_id NULL) on the other index.
CREATE UNIQUE INDEX uq_stock_movements_po ON public.stock_movements (po_item_id)
  WHERE movement_type = 'purchase' AND NOT is_reversal AND po_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_stock_movements_expense ON public.stock_movements (expense_id, expense_line_idx)
  WHERE movement_type = 'purchase' AND NOT is_reversal AND expense_id IS NOT NULL;
CREATE UNIQUE INDEX uq_stock_movements_transfer ON public.stock_movements (store_transfer_item_id, leg, is_reversal)
  WHERE movement_type = 'transfer';

ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sm_select ON public.stock_movements;
CREATE POLICY sm_select ON public.stock_movements FOR SELECT USING (user_can('finance.ledgers.inventory'));
-- All writes go through the SECURITY DEFINER functions below (00258 precedent).
REVOKE INSERT, UPDATE, DELETE ON public.stock_movements FROM authenticated, anon;

-- ═══════════════════════════════════════════════════════════════════════
-- B. Schema additions the instrumented paths need.
-- ═══════════════════════════════════════════════════════════════════════

-- Store Requisition gets a venue (required going forward on the app form;
-- still nullable here for old rows and for the FnB sync, which can't always
-- resolve one -- see fn_fnb_store_requisition_sync below).
ALTER TABLE public.store_requisitions ADD COLUMN venue_id integer REFERENCES public.venues(id);
CREATE INDEX idx_store_requisitions_venue ON public.store_requisitions (venue_id);

-- Permanently marks "was this requisition created under the new (venue +
-- allocation-tracking) system." Every row that exists at the moment this
-- migration runs is legacy -- backfilled to false below and never flipped
-- back to true afterward, even once edited. Without this, editing a
-- pre-migration requisition (picking a venue for the first time, since it's
-- now a required field) would draw its full historical qty from whatever
-- venue happens to be chosen today -- consumption already accounted for in
-- the one-time drift fix/opening rows below -- and, since that venue's
-- allocation usually doesn't actually hold that much, it posts a movement
-- for more than _stock_alloc_adjust can actually apply, creating a fresh
-- Unreconciled gap on every single edit. An untracked requisition's
-- movements stay posted at Unassigned regardless of its stored venue_id
-- (see _stock_mv_sync_requisition), and its allocation draw-down is
-- skipped (see rpc_update_store_requisition) -- so an edit can freely
-- change dates/remarks/casuals/venue without touching real stock, at the
-- cost of not tracking that one edit's quantity delta either (it shows as
-- Unreconciled, the documented fallback for anything outside v1's
-- instrumented scope).
ALTER TABLE public.store_requisitions ADD COLUMN alloc_tracked boolean NOT NULL DEFAULT true;
UPDATE public.store_requisitions SET alloc_tracked = false;

-- How much of a requisition line's qty was actually drawn down from venue
-- allocations (requisitions never block on insufficient allocation -- see
-- _stock_alloc_adjust below -- so this can be less than the line's own qty).
-- An edit/delete adds back exactly this much, not the full line qty.
-- Existing rows default to 0, which is correct: they never touched
-- allocations at all.
ALTER TABLE public.store_requisition_items ADD COLUMN alloc_deducted_qty numeric NOT NULL DEFAULT 0;

-- Purchase order receive gets a venue too (authenticated already holds
-- table-level INSERT/SELECT/UPDATE on this table -- confirmed via
-- information_schema.column_privileges -- so no extra grant is needed).
ALTER TABLE public.purchase_order_items ADD COLUMN receive_venue_id integer REFERENCES public.venues(id);

-- Deliberately NOT backfilled from events.venue_name/venue_id: every
-- pre-existing requisition stays venue_id NULL (Unassigned), same as its
-- alloc_tracked = false above -- if a historical backfill by venue turns out
-- to be needed later, it's a separate, later exercise, not guessed here.

-- ═══════════════════════════════════════════════════════════════════════
-- C. Internal helpers (SECURITY DEFINER, not directly callable by anyone --
--    only from the instrumented functions below, same convention as
--    _store_transfer_move_alloc, 00304).
-- ═══════════════════════════════════════════════════════════════════════

-- Adjusts one item's allocation at one venue by a signed delta. A positive
-- delta lands on (or creates) that venue's venue-level row, same
-- match/insert shape as fn_merge_inventory_item (00181). A negative delta
-- drains the venue's rows, venue-level first, deleting rows that reach
-- zero (both allocation tables forbid a zero row via CHECK (qty > 0)) --
-- and, unlike _store_transfer_move_alloc, NEVER RAISES if there isn't
-- enough: it drains what it can and stops, returning the amount actually
-- applied, because Store Requisition records consumption after the fact
-- and must never block on an allocation shortfall. A NULL venue (the
-- Unassigned bucket) is a no-op -- there is no real row to adjust.
CREATE OR REPLACE FUNCTION public._stock_alloc_adjust(
  p_source text, p_item_id bigint, p_venue_id integer, p_delta numeric)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_match_id bigint;
  v_match_qty numeric;
  v_left numeric;
  v_applied numeric := 0;
  v_rounded integer;
  r record;
BEGIN
  IF p_venue_id IS NULL OR p_delta = 0 THEN
    RETURN 0;
  END IF;

  IF p_source = 'inventory' THEN
    IF p_delta > 0 THEN
      -- inventory_items.qty is a true integer column, so a fractional delta
      -- (an inventory-sourced PO/expense line received with a non-whole
      -- qty -- requisitions block this, PO/expense receive doesn't) has to
      -- round before it can be stored here. A delta under 0.5 rounds to 0,
      -- which would otherwise try to INSERT a zero-qty row and fail
      -- venue_allocations' CHECK (qty > 0). Treated as "nothing to apply"
      -- instead -- same as this function's negative branch, it never
      -- raises; the gap just shows up as Unreconciled.
      v_rounded := ROUND(p_delta)::integer;
      IF v_rounded = 0 THEN
        RETURN 0;
      END IF;
      -- A sub-block, not the function body itself: it opens an implicit
      -- savepoint, so if some other trigger on this table (e.g. an
      -- allocation-can't-exceed-qty guard, if one exists -- not confirmed
      -- either way) rejects the write, only this attempt rolls back. The
      -- receive/requisition call that got us here never blocks on an
      -- allocation-side problem; it just shows up as Unreconciled, same as
      -- every other case this function already declines rather than raises.
      BEGIN
        SELECT id, qty INTO v_match_id, v_match_qty FROM public.venue_allocations
         WHERE item_id = p_item_id AND venue_id = p_venue_id
           AND sub_venue_id IS NULL AND sub_department_id IS NULL
         ORDER BY id LIMIT 1 FOR UPDATE;
        IF v_match_id IS NOT NULL THEN
          UPDATE public.venue_allocations SET qty = v_match_qty::integer + v_rounded WHERE id = v_match_id;
        ELSE
          INSERT INTO public.venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
          VALUES (p_item_id, p_venue_id, NULL, NULL, v_rounded);
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING '_stock_alloc_adjust: inventory add of % at item % venue % rejected: %', v_rounded, p_item_id, p_venue_id, SQLERRM;
        RETURN 0;
      END;
      RETURN v_rounded;
    ELSE
      v_left := ROUND(-p_delta);
      PERFORM 1 FROM public.venue_allocations WHERE item_id = p_item_id AND venue_id = p_venue_id FOR UPDATE;
      FOR r IN SELECT id, qty FROM public.venue_allocations
                WHERE item_id = p_item_id AND venue_id = p_venue_id
                ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
      LOOP
        EXIT WHEN v_left <= 0;
        IF r.qty <= v_left THEN
          DELETE FROM public.venue_allocations WHERE id = r.id;
          v_left := v_left - r.qty; v_applied := v_applied + r.qty;
        ELSE
          UPDATE public.venue_allocations SET qty = r.qty - v_left::integer WHERE id = r.id;
          v_applied := v_applied + v_left; v_left := 0;
        END IF;
      END LOOP;
      RETURN -v_applied;
    END IF;

  ELSIF p_source = 'catering_store' THEN
    IF p_delta > 0 THEN
      BEGIN
        SELECT id, qty INTO v_match_id, v_match_qty FROM public.cs_venue_allocations
         WHERE item_id = p_item_id AND venue_id = p_venue_id
           AND sub_venue_id IS NULL AND sub_department_id IS NULL
         ORDER BY id LIMIT 1 FOR UPDATE;
        IF v_match_id IS NOT NULL THEN
          UPDATE public.cs_venue_allocations SET qty = COALESCE(v_match_qty, 0) + p_delta WHERE id = v_match_id;
        ELSE
          INSERT INTO public.cs_venue_allocations (item_id, venue_id, sub_venue_id, sub_department_id, qty)
          VALUES (p_item_id, p_venue_id, NULL, NULL, p_delta);
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING '_stock_alloc_adjust: catering_store add of % at item % venue % rejected: %', p_delta, p_item_id, p_venue_id, SQLERRM;
        RETURN 0;
      END;
      RETURN p_delta;
    ELSE
      v_left := -p_delta;
      PERFORM 1 FROM public.cs_venue_allocations WHERE item_id = p_item_id AND venue_id = p_venue_id FOR UPDATE;
      FOR r IN SELECT id, qty FROM public.cs_venue_allocations
                WHERE item_id = p_item_id AND venue_id = p_venue_id
                ORDER BY sub_venue_id NULLS FIRST, sub_department_id NULLS FIRST, id
      LOOP
        EXIT WHEN v_left <= 0;
        IF r.qty <= v_left THEN
          DELETE FROM public.cs_venue_allocations WHERE id = r.id;
          v_left := v_left - r.qty; v_applied := v_applied + r.qty;
        ELSE
          UPDATE public.cs_venue_allocations SET qty = r.qty - v_left WHERE id = r.id;
          v_applied := v_applied + v_left; v_left := 0;
        END IF;
      END LOOP;
      RETURN -v_applied;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown item_source %', p_source;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._stock_alloc_adjust(text, bigint, integer, numeric) FROM PUBLIC, authenticated, anon;

-- Rebuilds every stock_movements row for one requisition from its current
-- document (deletes, then re-inserts one 'requisition' row per current
-- line) -- so an edit corrects history in place rather than appending a
-- correction, and calling it twice is always safe (used by both the live
-- RPCs and the one-time backfill below).
CREATE OR REPLACE FUNCTION public._stock_mv_sync_requisition(p_req_id bigint, p_is_backfill boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_venue_id integer;
  v_date date;
  v_alloc_tracked boolean;
  v_line record;
  v_catalog_unit text;
BEGIN
  SELECT venue_id, date_to, alloc_tracked INTO v_venue_id, v_date, v_alloc_tracked FROM public.store_requisitions WHERE id = p_req_id;
  IF NOT FOUND THEN RETURN; END IF;
  -- A requisition that predates alloc-tracking keeps posting at Unassigned
  -- forever, regardless of what venue_id it now carries (see alloc_tracked's
  -- own comment in section B) -- otherwise saving an edit on one would
  -- retroactively reassign its whole historical qty to whatever venue was
  -- just picked.
  IF NOT v_alloc_tracked THEN
    v_venue_id := NULL;
  END IF;

  DELETE FROM public.stock_movements WHERE store_requisition_id = p_req_id;

  FOR v_line IN
    SELECT sri.id, sri.item_source, sri.item_id, sri.qty, sri.unit
    FROM public.store_requisition_items sri
    JOIN public.store_requisition_dept_rows dr ON dr.id = sri.dept_row_id
    WHERE dr.store_requisition_id = p_req_id
  LOOP
    IF v_line.item_source = 'catering_store' THEN
      SELECT unit INTO v_catalog_unit FROM public.catering_store_items WHERE id = v_line.item_id;
    ELSE
      SELECT unit INTO v_catalog_unit FROM public.inventory_items WHERE id = v_line.item_id;
    END IF;

    INSERT INTO public.stock_movements
      (item_source, item_id, venue_id, movement_type, qty, business_date, line_unit, unit_mismatch,
       store_requisition_id, store_requisition_item_id, is_backfill)
    VALUES
      (v_line.item_source, v_line.item_id, v_venue_id, 'requisition', -v_line.qty, v_date, v_line.unit,
       (v_catalog_unit IS NOT NULL AND lower(trim(v_catalog_unit)) IS DISTINCT FROM lower(trim(v_line.unit))),
       p_req_id, v_line.id, p_is_backfill);
  END LOOP;
END;
$function$;
REVOKE ALL ON FUNCTION public._stock_mv_sync_requisition(bigint, boolean) FROM PUBLIC, authenticated, anon;

-- Posts one 'purchase' movement and (unless it's a backfill row) applies
-- the matching allocation increment. Guarded by the partial unique indexes
-- above via ON CONFLICT DO NOTHING -- if the row already exists (a retried
-- trigger fire), FOUND is false and the allocation adjustment is skipped
-- too, so a retry can never double-count.
CREATE OR REPLACE FUNCTION public._stock_mv_purchase(
  p_source text, p_item_id bigint, p_venue_id integer, p_qty numeric, p_date date, p_unit text,
  p_po_item_id uuid DEFAULT NULL, p_expense_id bigint DEFAULT NULL, p_expense_line_idx integer DEFAULT NULL,
  p_is_backfill boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_catalog_unit text;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN RETURN; END IF;

  IF p_source = 'catering_store' THEN
    SELECT unit INTO v_catalog_unit FROM public.catering_store_items WHERE id = p_item_id;
  ELSE
    SELECT unit INTO v_catalog_unit FROM public.inventory_items WHERE id = p_item_id;
  END IF;

  INSERT INTO public.stock_movements
    (item_source, item_id, venue_id, movement_type, qty, business_date, line_unit, unit_mismatch,
     po_item_id, expense_id, expense_line_idx, is_backfill)
  VALUES
    (p_source, p_item_id, p_venue_id, 'purchase', p_qty, p_date, p_unit,
     (v_catalog_unit IS NOT NULL AND p_unit IS NOT NULL AND lower(trim(v_catalog_unit)) IS DISTINCT FROM lower(trim(p_unit))),
     p_po_item_id, p_expense_id, p_expense_line_idx, p_is_backfill)
  ON CONFLICT DO NOTHING;

  IF FOUND AND NOT p_is_backfill THEN
    PERFORM public._stock_alloc_adjust(p_source, p_item_id, p_venue_id, p_qty);
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._stock_mv_purchase(text, bigint, integer, numeric, date, text, uuid, bigint, integer, boolean) FROM PUBLIC, authenticated, anon;

-- ═══════════════════════════════════════════════════════════════════════
-- D. Instrumented paths -- every function below is CREATE OR REPLACE,
--    copied from its live definition (confirmed via pg_get_functiondef
--    before writing this) with only the additions called out inline.
-- ═══════════════════════════════════════════════════════════════════════

-- Store Requisition submit: now requires a venue (rejects NULL -- the form
-- always sends one; p_venue_id keeps a default so a stray old caller still
-- resolves to a function, just one that then raises "Venue is required"
-- instead of PostgREST's ambiguous-overload error). Each item line also draws down
-- that venue's allocations (never blocking -- see _stock_alloc_adjust),
-- records how much was actually applied in alloc_deducted_qty, and
-- inventory-sourced lines must be whole numbers (inventory_items.qty is a
-- true integer column; a fractional line would silently round otherwise).
-- CREATE OR REPLACE with an added argument creates a SECOND, overloaded
-- function rather than replacing the old one -- the old 6-argument version
-- would stay callable (and PostgREST would then refuse both as ambiguous
-- for any call that omits p_venue_id). Drop the exact old signature first.
DROP FUNCTION IF EXISTS public.rpc_submit_store_requisition(date, date, jsonb, bigint[], text, text[]);
CREATE OR REPLACE FUNCTION public.rpc_submit_store_requisition(p_date_from date, p_date_to date, p_dept_rows jsonb, p_event_ids bigint[] DEFAULT '{}'::bigint[], p_requisition_no text DEFAULT NULL::text, p_casual_slip_paths text[] DEFAULT '{}'::text[], p_venue_id integer DEFAULT NULL)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_req_id bigint;
  v_dept_row jsonb;
  v_dept_row_id bigint;
  v_item jsonb;
  v_casual jsonb;
  v_adj jsonb;
  v_line jsonb;
  v_total bigint := 0;
  v_amount bigint;
  v_sort int := 0;
  v_sri_id bigint;
  v_applied numeric;
BEGIN
  IF NOT user_can('procurement.requisitions') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF p_date_to < p_date_from THEN
    RAISE EXCEPTION 'To date cannot be before From date';
  END IF;
  IF p_venue_id IS NULL THEN
    RAISE EXCEPTION 'Venue is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_venue_id AND active) THEN
    RAISE EXCEPTION 'Venue not found or inactive';
  END IF;

  INSERT INTO public.store_requisitions (date_from, date_to, created_by, event_ids, requisition_no, casual_slip_paths, venue_id)
  VALUES (p_date_from, p_date_to, auth.uid(), COALESCE(p_event_ids, '{}'::bigint[]), NULLIF(trim(p_requisition_no), ''), COALESCE(p_casual_slip_paths, '{}'::text[]), p_venue_id)
  RETURNING id INTO v_req_id;

  FOR v_dept_row IN SELECT * FROM jsonb_array_elements(p_dept_rows) LOOP
    v_sort := v_sort + 1;
    INSERT INTO public.store_requisition_dept_rows (store_requisition_id, department_id, sub_department_id, section, remarks, req_no, req_image_paths, sort_order)
    VALUES (
      v_req_id,
      (v_dept_row->>'department_id')::bigint,
      (v_dept_row->>'sub_department_id')::bigint,
      v_dept_row->>'section',
      v_dept_row->>'remarks',
      NULLIF(trim(v_dept_row->>'req_no'), ''),
      COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(COALESCE(v_dept_row->'req_image_paths', '[]'::jsonb)) x), '{}'::text[]),
      v_sort
    )
    RETURNING id INTO v_dept_row_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'items', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_item->>'qty')::numeric * (v_item->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_items (dept_row_id, item_source, item_id, item_name, unit, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        v_item->>'item_source',
        (v_item->>'item_id')::bigint,
        v_item->>'item_name',
        v_item->>'unit',
        (v_item->>'qty')::numeric,
        (v_item->>'rate_paise')::bigint,
        v_amount
      )
      RETURNING id INTO v_sri_id;
      v_total := v_total + v_amount;

      IF v_item->>'item_source' = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
      ELSE
        IF (v_item->>'qty')::numeric <> trunc((v_item->>'qty')::numeric) THEN
          RAISE EXCEPTION '% must be requisitioned in whole numbers', v_item->>'item_name';
        END IF;
        UPDATE public.inventory_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
      END IF;

      v_applied := public._stock_alloc_adjust(v_item->>'item_source', (v_item->>'item_id')::bigint, p_venue_id, -(v_item->>'qty')::numeric);
      UPDATE public.store_requisition_items SET alloc_deducted_qty = -v_applied WHERE id = v_sri_id;
    END LOOP;

    FOR v_casual IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'casuals', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_casual->>'qty')::numeric * (v_casual->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_casuals (dept_row_id, casual_roster_id, casual_type, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        NULLIF(v_casual->>'casual_roster_id', '')::bigint,
        v_casual->>'casual_type',
        (v_casual->>'qty')::numeric,
        (v_casual->>'rate_paise')::bigint,
        v_amount
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_line IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'expense_lines', '[]'::jsonb)) LOOP
      v_amount := (v_line->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_lines (dept_row_id, expense_type_id, expense_sub_type_id, qty, rate_paise, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_line->>'expense_type_id')::bigint,
        NULLIF(v_line->>'expense_sub_type_id', '')::bigint,
        (v_line->>'qty')::numeric,
        (v_line->>'rate_paise')::bigint,
        v_amount,
        COALESCE(v_line->'meta', '{}'::jsonb),
        NULLIF(trim(v_line->>'remarks'), '')
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_adj IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'adjustments', '[]'::jsonb)) LOOP
      v_amount := (v_adj->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_adjustments (dept_row_id, expense_type_id, expense_sub_type_id, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_adj->>'expense_type_id')::bigint,
        NULLIF(v_adj->>'expense_sub_type_id', '')::bigint,
        v_amount,
        COALESCE(v_adj->'meta', '{}'::jsonb),
        NULLIF(trim(v_adj->>'remarks'), '')
      );
      v_total := v_total - v_amount;
    END LOOP;
  END LOOP;

  UPDATE public.store_requisitions SET total_paise = v_total WHERE id = v_req_id;
  PERFORM public._stock_mv_sync_requisition(v_req_id);

  RETURN v_req_id;
END;
$function$;

-- Store Requisition update: reverses the OLD version's stock effect first
-- (catalog qty, as before, plus whatever alloc_deducted_qty the old lines
-- actually drew down from the OLD venue), then applies the new version the
-- same way submit does, against the (possibly different) new venue.
DROP FUNCTION IF EXISTS public.rpc_update_store_requisition(bigint, date, date, jsonb, bigint[], text, text[]);
CREATE OR REPLACE FUNCTION public.rpc_update_store_requisition(p_id bigint, p_date_from date, p_date_to date, p_dept_rows jsonb, p_event_ids bigint[] DEFAULT '{}'::bigint[], p_requisition_no text DEFAULT NULL::text, p_casual_slip_paths text[] DEFAULT '{}'::text[], p_venue_id integer DEFAULT NULL)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item record;
  v_dept_row jsonb;
  v_dept_row_id bigint;
  v_it jsonb;
  v_casual jsonb;
  v_adj jsonb;
  v_line jsonb;
  v_total bigint := 0;
  v_amount bigint;
  v_sort int := 0;
  v_old_venue_id integer;
  v_alloc_tracked boolean;
  v_eff_venue_id integer;
  v_sri_id bigint;
  v_applied numeric;
BEGIN
  IF NOT user_can('procurement.requisitions') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  SELECT venue_id, alloc_tracked INTO v_old_venue_id, v_alloc_tracked FROM public.store_requisitions WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Store requisition not found';
  END IF;
  -- A requisition that predates alloc-tracking never draws allocation,
  -- however it's edited -- see alloc_tracked's comment in section B. Its
  -- reversal loop below already no-ops (alloc_deducted_qty is 0 on every
  -- legacy line), so only the new-lines loop needs the NULL-venue override.
  v_eff_venue_id := CASE WHEN v_alloc_tracked THEN p_venue_id ELSE NULL END;
  IF p_date_to < p_date_from THEN
    RAISE EXCEPTION 'To date cannot be before From date';
  END IF;
  IF p_venue_id IS NULL THEN
    RAISE EXCEPTION 'Venue is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = p_venue_id AND active) THEN
    RAISE EXCEPTION 'Venue not found or inactive';
  END IF;

  -- Reverse the stock effect of the version being replaced.
  FOR v_item IN
    SELECT sri.item_source, sri.item_id, sri.qty, sri.alloc_deducted_qty
    FROM public.store_requisition_items sri
    JOIN public.store_requisition_dept_rows dr ON dr.id = sri.dept_row_id
    WHERE dr.store_requisition_id = p_id
  LOOP
    IF v_item.item_source = 'catering_store' THEN
      UPDATE public.catering_store_items SET qty = qty + v_item.qty WHERE id = v_item.item_id;
    ELSE
      UPDATE public.inventory_items SET qty = qty + v_item.qty WHERE id = v_item.item_id;
    END IF;
    IF COALESCE(v_item.alloc_deducted_qty, 0) > 0 THEN
      PERFORM public._stock_alloc_adjust(v_item.item_source, v_item.item_id, v_old_venue_id, v_item.alloc_deducted_qty);
    END IF;
  END LOOP;

  -- expense_adjustments/expense_lines carry no stock/wallet effect to
  -- reverse -- they simply cease to exist with the dept row below, same as
  -- items/casuals.
  DELETE FROM public.store_requisition_dept_rows WHERE store_requisition_id = p_id;

  UPDATE public.store_requisitions
  SET date_from = p_date_from, date_to = p_date_to, total_paise = 0,
      event_ids = COALESCE(p_event_ids, '{}'::bigint[]),
      requisition_no = NULLIF(trim(p_requisition_no), ''),
      casual_slip_paths = COALESCE(p_casual_slip_paths, '{}'::text[]),
      venue_id = p_venue_id
  WHERE id = p_id;

  FOR v_dept_row IN SELECT * FROM jsonb_array_elements(p_dept_rows) LOOP
    v_sort := v_sort + 1;
    INSERT INTO public.store_requisition_dept_rows (store_requisition_id, department_id, sub_department_id, section, remarks, req_no, req_image_paths, sort_order)
    VALUES (
      p_id,
      (v_dept_row->>'department_id')::bigint,
      (v_dept_row->>'sub_department_id')::bigint,
      v_dept_row->>'section',
      v_dept_row->>'remarks',
      NULLIF(trim(v_dept_row->>'req_no'), ''),
      COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(COALESCE(v_dept_row->'req_image_paths', '[]'::jsonb)) x), '{}'::text[]),
      v_sort
    )
    RETURNING id INTO v_dept_row_id;

    FOR v_it IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'items', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_it->>'qty')::numeric * (v_it->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_items (dept_row_id, item_source, item_id, item_name, unit, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        v_it->>'item_source',
        (v_it->>'item_id')::bigint,
        v_it->>'item_name',
        v_it->>'unit',
        (v_it->>'qty')::numeric,
        (v_it->>'rate_paise')::bigint,
        v_amount
      )
      RETURNING id INTO v_sri_id;
      v_total := v_total + v_amount;

      IF v_it->>'item_source' = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = qty - (v_it->>'qty')::numeric WHERE id = (v_it->>'item_id')::bigint;
      ELSE
        IF (v_it->>'qty')::numeric <> trunc((v_it->>'qty')::numeric) THEN
          RAISE EXCEPTION '% must be requisitioned in whole numbers', v_it->>'item_name';
        END IF;
        UPDATE public.inventory_items SET qty = qty - (v_it->>'qty')::numeric WHERE id = (v_it->>'item_id')::bigint;
      END IF;

      v_applied := public._stock_alloc_adjust(v_it->>'item_source', (v_it->>'item_id')::bigint, v_eff_venue_id, -(v_it->>'qty')::numeric);
      UPDATE public.store_requisition_items SET alloc_deducted_qty = -v_applied WHERE id = v_sri_id;
    END LOOP;

    FOR v_casual IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'casuals', '[]'::jsonb)) LOOP
      v_amount := ROUND((v_casual->>'qty')::numeric * (v_casual->>'rate_paise')::numeric);
      INSERT INTO public.store_requisition_casuals (dept_row_id, casual_roster_id, casual_type, qty, rate_paise, amount_paise)
      VALUES (
        v_dept_row_id,
        NULLIF(v_casual->>'casual_roster_id', '')::bigint,
        v_casual->>'casual_type',
        (v_casual->>'qty')::numeric,
        (v_casual->>'rate_paise')::bigint,
        v_amount
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_line IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'expense_lines', '[]'::jsonb)) LOOP
      v_amount := (v_line->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_lines (dept_row_id, expense_type_id, expense_sub_type_id, qty, rate_paise, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_line->>'expense_type_id')::bigint,
        NULLIF(v_line->>'expense_sub_type_id', '')::bigint,
        (v_line->>'qty')::numeric,
        (v_line->>'rate_paise')::bigint,
        v_amount,
        COALESCE(v_line->'meta', '{}'::jsonb),
        NULLIF(trim(v_line->>'remarks'), '')
      );
      v_total := v_total + v_amount;
    END LOOP;

    FOR v_adj IN SELECT * FROM jsonb_array_elements(COALESCE(v_dept_row->'adjustments', '[]'::jsonb)) LOOP
      v_amount := (v_adj->>'amount_paise')::bigint;
      INSERT INTO public.store_requisition_expense_adjustments (dept_row_id, expense_type_id, expense_sub_type_id, amount_paise, meta, remarks)
      VALUES (
        v_dept_row_id,
        (v_adj->>'expense_type_id')::bigint,
        NULLIF(v_adj->>'expense_sub_type_id', '')::bigint,
        v_amount,
        COALESCE(v_adj->'meta', '{}'::jsonb),
        NULLIF(trim(v_adj->>'remarks'), '')
      );
      v_total := v_total - v_amount;
    END LOOP;
  END LOOP;

  UPDATE public.store_requisitions SET total_paise = v_total WHERE id = p_id;
  PERFORM public._stock_mv_sync_requisition(p_id);

  RETURN p_id;
END;
$function$;

-- Store Requisition delete: same allocation reversal as update, then
-- delete -- stock_movements rows for this requisition are removed by their
-- own ON DELETE CASCADE (store_requisition_id references store_requisitions).
CREATE OR REPLACE FUNCTION public.rpc_delete_store_requisition(p_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item record;
  v_venue_id integer;
BEGIN
  IF NOT user_can('procurement.requisitions') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  SELECT venue_id INTO v_venue_id FROM public.store_requisitions WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Store requisition not found';
  END IF;

  FOR v_item IN
    SELECT sri.item_source, sri.item_id, sri.qty, sri.alloc_deducted_qty
    FROM public.store_requisition_items sri
    JOIN public.store_requisition_dept_rows dr ON dr.id = sri.dept_row_id
    WHERE dr.store_requisition_id = p_id
  LOOP
    IF v_item.item_source = 'catering_store' THEN
      UPDATE public.catering_store_items SET qty = qty + v_item.qty WHERE id = v_item.item_id;
    ELSE
      UPDATE public.inventory_items SET qty = qty + v_item.qty WHERE id = v_item.item_id;
    END IF;
    IF COALESCE(v_item.alloc_deducted_qty, 0) > 0 THEN
      PERFORM public._stock_alloc_adjust(v_item.item_source, v_item.item_id, v_venue_id, v_item.alloc_deducted_qty);
    END IF;
  END LOOP;

  DELETE FROM public.store_requisitions WHERE id = p_id;
END;
$function$;

-- FnB store requisition sync: a new requisition's venue stays NULL
-- (Unassigned) -- FnBapp has no venue picker of its own, and event.venue_name
-- is too lossy to resolve reliably (see the Store Requisition venue
-- decisions). Ops can assign the real venue afterward by editing the
-- requisition in the app. On a merge, only the newly-issued qty is drawn
-- from allocations this call -- same "once per call" rule the catalog
-- decrement already follows -- accumulated into alloc_deducted_qty across
-- repeated merges into the same line.
CREATE OR REPLACE FUNCTION public.fn_fnb_store_requisition_sync(p_payload jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_sync_ref text := p_payload->>'sync_ref';
  v_existing_id bigint;
  v_dept_id bigint;
  v_sub_dept_id bigint;
  v_section_name text := p_payload->>'section_name';
  v_ops_section text;
  v_ops_sub_department text;
  v_entry_date date := (p_payload->>'entry_date')::date;
  v_event_id bigint := NULLIF(p_payload->>'event_id', '')::bigint;
  v_event_ids bigint[];
  v_req_id bigint;
  v_dept_row_id bigint;
  v_item jsonb;
  v_amount bigint;
  v_rate bigint;
  v_total bigint := 0;
  v_remarks text;
  v_existing_item_id bigint;
  v_existing_qty numeric;
  v_venue_id integer;
  v_applied numeric;
BEGIN
  IF v_sync_ref IS NULL OR trim(v_sync_ref) = '' THEN
    RAISE EXCEPTION 'sync_ref required' USING ERRCODE = 'P0001';
  END IF;
  IF v_entry_date IS NULL THEN
    RAISE EXCEPTION 'entry_date required' USING ERRCODE = 'P0001';
  END IF;
  IF v_section_name IS NULL OR trim(v_section_name) = '' THEN
    RAISE EXCEPTION 'section_name required' USING ERRCODE = 'P0001';
  END IF;
  IF jsonb_typeof(p_payload->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(p_payload->'items') = 0 THEN
    RAISE EXCEPTION 'items[] required' USING ERRCODE = 'P0001';
  END IF;

  -- Idempotent: a retried call with the same sync_ref -- whether it created
  -- its own row or merged into an existing one -- returns that same row,
  -- never re-deducting or re-merging.
  SELECT id INTO v_existing_id FROM public.store_requisitions WHERE v_sync_ref = ANY(fnb_sync_refs);
  IF v_existing_id IS NOT NULL THEN
    RETURN v_existing_id;
  END IF;

  v_event_ids := CASE WHEN v_event_id IS NOT NULL THEN ARRAY[v_event_id] ELSE '{}'::bigint[] END;

  -- No venue guess from the event here (FnBapp has no venue picker of its
  -- own, and event.venue_name is too lossy to resolve reliably -- see the
  -- Store Requisition venue decisions). A new FnB-synced requisition posts
  -- at Unassigned; ops can pick the real venue afterward by editing it in
  -- the app, same as any other requisition.

  SELECT ops_section, ops_sub_department INTO v_ops_section, v_ops_sub_department
  FROM public.fnb_section_map WHERE fnb_section_name = v_section_name;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No section mapping for "%" -- add a row to fnb_section_map', v_section_name USING ERRCODE = 'P0001';
  END IF;

  SELECT id INTO v_dept_id FROM public.departments WHERE name = 'Catering' LIMIT 1;
  IF v_dept_id IS NULL THEN
    RAISE EXCEPTION 'Catering department not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT id INTO v_sub_dept_id FROM public.sub_departments WHERE department_id = v_dept_id AND name = v_ops_sub_department LIMIT 1;
  IF v_sub_dept_id IS NULL THEN
    RAISE EXCEPTION 'Catering -> % sub-department not found', v_ops_sub_department USING ERRCODE = 'P0002';
  END IF;

  -- ═══ Find an open (same day, same station, same function) Fnbapp row to merge into ═══
  SELECT sr.id, dr.id INTO v_req_id, v_dept_row_id
  FROM public.store_requisitions sr
  JOIN public.store_requisition_dept_rows dr ON dr.store_requisition_id = sr.id
  WHERE sr.source = 'fnbapp'
    AND sr.date_from = v_entry_date AND sr.date_to = v_entry_date
    AND sr.event_ids = v_event_ids
    AND dr.fnb_section_name = v_section_name
  LIMIT 1;

  IF v_req_id IS NOT NULL THEN
    -- ═══ Merge: fold each incoming item into the existing dept row ═══
    -- The venue to draw allocation from is this requisition's OWN stored
    -- venue_id, not the event's (v_venue_id, above) -- a user can edit a
    -- synced requisition's venue in the app after it's created, and
    -- _stock_mv_sync_requisition (called below) always posts the movement
    -- row at the stored venue. Re-deriving from the event here would draw
    -- allocation from one venue while the ledger shows the movement at
    -- another.
    SELECT venue_id INTO v_venue_id FROM public.store_requisitions WHERE id = v_req_id;
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_payload->'items') LOOP
      IF v_item->>'item_source' NOT IN ('inventory', 'catering_store') THEN
        RAISE EXCEPTION 'item_source must be inventory or catering_store, got %', v_item->>'item_source' USING ERRCODE = 'P0001';
      END IF;
      IF COALESCE((v_item->>'qty')::numeric, 0) <= 0 THEN
        RAISE EXCEPTION 'qty must be > 0 for item %', v_item->>'item_name' USING ERRCODE = 'P0001';
      END IF;

      v_rate := COALESCE(public.fn_item_latest_rate((v_item->>'item_id')::bigint, v_item->>'item_source'), 0);

      SELECT id, qty INTO v_existing_item_id, v_existing_qty
      FROM public.store_requisition_items
      WHERE dept_row_id = v_dept_row_id
        AND item_source = v_item->>'item_source'
        AND item_id = (v_item->>'item_id')::bigint;

      IF v_existing_item_id IS NOT NULL THEN
        v_existing_qty := v_existing_qty + (v_item->>'qty')::numeric;
        v_amount := ROUND(v_existing_qty * v_rate);
        UPDATE public.store_requisition_items
          SET qty = v_existing_qty, rate_paise = v_rate, amount_paise = v_amount
          WHERE id = v_existing_item_id;
      ELSE
        v_amount := ROUND((v_item->>'qty')::numeric * v_rate);
        INSERT INTO public.store_requisition_items (dept_row_id, item_source, item_id, item_name, unit, qty, rate_paise, amount_paise)
        VALUES (
          v_dept_row_id, v_item->>'item_source', (v_item->>'item_id')::bigint, v_item->>'item_name',
          v_item->>'unit', (v_item->>'qty')::numeric, v_rate, v_amount
        )
        RETURNING id INTO v_existing_item_id;
      END IF;

      -- The newly-issued qty is genuinely new stock leaving right now --
      -- deducted once per call regardless of whether its item row is new or
      -- topped up.
      IF v_item->>'item_source' = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
      ELSE
        UPDATE public.inventory_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
      END IF;

      v_applied := public._stock_alloc_adjust(v_item->>'item_source', (v_item->>'item_id')::bigint, v_venue_id, -(v_item->>'qty')::numeric);
      UPDATE public.store_requisition_items SET alloc_deducted_qty = COALESCE(alloc_deducted_qty, 0) + (-v_applied) WHERE id = v_existing_item_id;
    END LOOP;

    SELECT COALESCE(SUM(amount_paise), 0) INTO v_total
    FROM public.store_requisition_items sri
    JOIN public.store_requisition_dept_rows dr ON dr.id = sri.dept_row_id
    WHERE dr.store_requisition_id = v_req_id;

    UPDATE public.store_requisitions
      SET total_paise = v_total, fnb_sync_refs = array_append(fnb_sync_refs, v_sync_ref)
      WHERE id = v_req_id;

    PERFORM public._stock_mv_sync_requisition(v_req_id);

    RETURN v_req_id;
  END IF;

  -- ═══ No open row -- create one, exactly as before ═══
  v_remarks := 'Synced from Fnbapp'
    || COALESCE(' -- issued by ' || (p_payload->>'issued_by'), '')
    || ' -- station: ' || v_section_name
    || CASE WHEN v_ops_section IS NULL THEN ' (unmapped section, needs review)' ELSE '' END;

  INSERT INTO public.store_requisitions (date_from, date_to, created_by, event_ids, source, fnb_sync_ref, fnb_sync_refs, fnb_issued_by, venue_id)
  VALUES (
    v_entry_date, v_entry_date, NULL, v_event_ids,
    'fnbapp', v_sync_ref, ARRAY[v_sync_ref], p_payload->>'issued_by', v_venue_id
  )
  RETURNING id INTO v_req_id;

  INSERT INTO public.store_requisition_dept_rows (store_requisition_id, department_id, sub_department_id, section, remarks, sort_order, fnb_section_name)
  VALUES (v_req_id, v_dept_id, v_sub_dept_id, v_ops_section, v_remarks, 1, v_section_name)
  RETURNING id INTO v_dept_row_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_payload->'items') LOOP
    IF v_item->>'item_source' NOT IN ('inventory', 'catering_store') THEN
      RAISE EXCEPTION 'item_source must be inventory or catering_store, got %', v_item->>'item_source' USING ERRCODE = 'P0001';
    END IF;
    IF COALESCE((v_item->>'qty')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'qty must be > 0 for item %', v_item->>'item_name' USING ERRCODE = 'P0001';
    END IF;

    v_rate := COALESCE(public.fn_item_latest_rate((v_item->>'item_id')::bigint, v_item->>'item_source'), 0);
    v_amount := ROUND((v_item->>'qty')::numeric * v_rate);

    INSERT INTO public.store_requisition_items (dept_row_id, item_source, item_id, item_name, unit, qty, rate_paise, amount_paise)
    VALUES (
      v_dept_row_id,
      v_item->>'item_source',
      (v_item->>'item_id')::bigint,
      v_item->>'item_name',
      v_item->>'unit',
      (v_item->>'qty')::numeric,
      v_rate,
      v_amount
    )
    RETURNING id INTO v_existing_item_id;
    v_total := v_total + v_amount;

    IF v_item->>'item_source' = 'catering_store' THEN
      UPDATE public.catering_store_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
    ELSE
      UPDATE public.inventory_items SET qty = qty - (v_item->>'qty')::numeric WHERE id = (v_item->>'item_id')::bigint;
    END IF;

    v_applied := public._stock_alloc_adjust(v_item->>'item_source', (v_item->>'item_id')::bigint, v_venue_id, -(v_item->>'qty')::numeric);
    UPDATE public.store_requisition_items SET alloc_deducted_qty = -v_applied WHERE id = v_existing_item_id;
  END LOOP;

  UPDATE public.store_requisitions SET total_paise = v_total WHERE id = v_req_id;
  PERFORM public._stock_mv_sync_requisition(v_req_id);

  RETURN v_req_id;
END;
$function$;

-- Store Transfer fulfil: after moving each line's allocation, post its two
-- movement rows (out at the sender, in at the receiver), dated posted_on.
CREATE OR REPLACE FUNCTION public.rpc_fulfil_store_transfer(p_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_row record;
  v_line record;
  v_posted_on date;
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

  v_posted_on := (now() AT TIME ZONE 'Asia/Kolkata')::date;

  FOR v_line IN SELECT * FROM public.store_transfer_items WHERE store_transfer_id = p_id ORDER BY sort_order LOOP
    PERFORM public._store_transfer_move_alloc(v_line.item_source, v_line.item_id, v_line.item_name, v_row.from_venue_id, v_row.to_venue_id, v_line.qty);

    INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id)
    VALUES (v_line.item_source, v_line.item_id, v_row.from_venue_id, 'transfer', 'out', -v_line.qty, v_posted_on, v_line.unit, v_row.to_venue_id, p_id, v_line.id);
    INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id)
    VALUES (v_line.item_source, v_line.item_id, v_row.to_venue_id, 'transfer', 'in', v_line.qty, v_posted_on, v_line.unit, v_row.from_venue_id, p_id, v_line.id);
  END LOOP;

  UPDATE public.store_transfers
  SET status = 'fulfilled', fulfilled_by = auth.uid(), fulfilled_at = now(), posted_on = v_posted_on
  WHERE id = p_id;

  RETURN p_id;
END;
$function$;

-- Store Transfer reverse: opposite-signed rows on the SAME legs (from_venue
-- stays 'out', to_venue stays 'in') so a venue's "Transfers out"/"Transfers
-- in" totals net to zero after a reversal, dated reversed_on -- the
-- original fulfilled pair is never rewritten.
CREATE OR REPLACE FUNCTION public.rpc_reverse_store_transfer(p_id bigint, p_reason text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_row record;
  v_line record;
  v_reversed_on date;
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

  v_reversed_on := (now() AT TIME ZONE 'Asia/Kolkata')::date;

  FOR v_line IN SELECT * FROM public.store_transfer_items WHERE store_transfer_id = p_id ORDER BY sort_order LOOP
    PERFORM public._store_transfer_move_alloc(v_line.item_source, v_line.item_id, v_line.item_name, v_row.to_venue_id, v_row.from_venue_id, v_line.qty);

    INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, is_reversal, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id)
    VALUES (v_line.item_source, v_line.item_id, v_row.from_venue_id, 'transfer', 'out', true, v_line.qty, v_reversed_on, v_line.unit, v_row.to_venue_id, p_id, v_line.id);
    INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, is_reversal, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id)
    VALUES (v_line.item_source, v_line.item_id, v_row.to_venue_id, 'transfer', 'in', true, -v_line.qty, v_reversed_on, v_line.unit, v_row.from_venue_id, p_id, v_line.id);
  END LOOP;

  UPDATE public.store_transfers
  SET status = 'reversed', reversed_by = auth.uid(), reversed_at = now(),
      reversed_on = v_reversed_on, reverse_reason = trim(p_reason)
  WHERE id = p_id;

  RETURN p_id;
END;
$function$;

-- Purchase order receive: patches the REAL qty-bump trigger in place
-- (confirmed via pg_get_functiondef -- it fires on NEW.status='received' AND
-- OLD.status IS DISTINCT FROM 'received', not specifically purchased->
-- received) rather than adding a second trigger with a possibly-divergent
-- condition. PO returns never reduce qty anywhere (confirmed: this trigger
-- only fires on arrival AT received, and record_po_return doesn't touch
-- qty), so there is no reversal case to add here either.
CREATE OR REPLACE FUNCTION public.auto_bump_inventory()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_qty numeric;
BEGIN
  IF NEW.status = 'received' AND (OLD.status IS DISTINCT FROM 'received') THEN
    v_qty := COALESCE(NEW.actual_qty, NEW.qty_ordered);

    IF NEW._source = 'inventory' AND NEW.item_id IS NOT NULL THEN
      UPDATE inventory_items SET qty = qty + v_qty WHERE id = NEW.item_id;
      PERFORM public._stock_mv_purchase('inventory', NEW.item_id, NEW.receive_venue_id, v_qty,
        (COALESCE(NEW.received_at, now()) AT TIME ZONE 'Asia/Kolkata')::date, NEW.unit, p_po_item_id => NEW.id);
    ELSIF NEW._source = 'catering_store' AND NEW.item_id IS NOT NULL THEN
      UPDATE catering_store_items SET qty = qty + v_qty WHERE id = NEW.item_id;
      PERFORM public._stock_mv_purchase('catering_store', NEW.item_id, NEW.receive_venue_id, v_qty,
        (COALESCE(NEW.received_at, now()) AT TIME ZONE 'Asia/Kolkata')::date, NEW.unit, p_po_item_id => NEW.id);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- Expense item receipts, array shape (current) and legacy singular shape:
-- each newly-resolved line posts a 'purchase' movement too, venued from the
-- expense's own allocations when they all agree on one venue (no profile
-- fallback here -- an unverified column reference inside a SECURITY
-- DEFINER function is a worse risk than just leaving it Unassigned).
-- cancel_expense_item_receipt needs no matching change: it only operates on
-- a still-pending receipt, and qty is only ever bumped once a line resolves
-- to received -- a pending line cancelled this way never had its qty
-- bumped, so there is nothing to reverse.
CREATE OR REPLACE FUNCTION public.fn_auto_receive_expense(p_expense_id bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_meta      jsonb;
  v_has_array boolean;
  v_items     jsonb;
  v_item      jsonb;
  v_idx       integer;
  v_item_id   bigint;
  v_source    text;
  v_qty       numeric;
  v_patch     jsonb;
  v_all_done  boolean;
  v_received  integer := 0;
  v_venue     integer;
  v_unit      text;
  v_date      date;
BEGIN
  SELECT metadata INTO v_meta
    FROM public.expenses
    WHERE id = p_expense_id AND item_receipt_status = 'pending'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT (CASE WHEN bool_and(venue_id IS NOT NULL) AND count(DISTINCT venue_id) = 1 THEN min(venue_id) ELSE NULL END)
    INTO v_venue FROM public.expense_allocations WHERE expense_id = p_expense_id;
  v_date := (now() AT TIME ZONE 'Asia/Kolkata')::date;

  v_has_array := jsonb_typeof(v_meta->'item_receipts') = 'array';

  IF v_has_array THEN
    v_items := v_meta->'item_receipts';
    FOR v_idx IN 0 .. jsonb_array_length(v_items) - 1 LOOP
      v_item := v_items->v_idx;

      IF (v_item->>'resulting_item_id') IS NOT NULL OR (v_item->>'cancel_reason') IS NOT NULL THEN
        CONTINUE; -- already resolved
      END IF;

      v_source := v_item->>'matched_source';
      IF v_source IS NULL OR v_source NOT IN ('inventory', 'catering_store') THEN
        CONTINUE; -- no match yet -- needs a human to create a new item
      END IF;

      v_item_id := NULL;
      BEGIN
        v_item_id := (v_item->>'matched_item_id')::bigint;
      EXCEPTION WHEN OTHERS THEN
        v_item_id := NULL;
      END;
      IF v_item_id IS NULL THEN CONTINUE; END IF;

      v_qty := NULL;
      BEGIN
        v_qty := COALESCE((v_item->>'qty_received')::numeric, (v_item->>'qty')::numeric);
      EXCEPTION WHEN OTHERS THEN
        v_qty := NULL;
      END;
      IF v_qty IS NULL OR v_qty <= 0 THEN CONTINUE; END IF;

      v_unit := v_item->>'unit';
      IF v_source = 'catering_store' THEN
        UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
      ELSE
        UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
      END IF;
      IF NOT FOUND THEN CONTINUE; END IF; -- matched item no longer exists -- leave line pending

      PERFORM public._stock_mv_purchase(v_source, v_item_id, v_venue, v_qty, v_date, v_unit,
        p_expense_id => p_expense_id, p_expense_line_idx => v_idx);

      v_patch := jsonb_build_object(
        'resulting_item_id', v_item_id::text,
        'matched_source',    v_source,
        'qty_received',      v_qty,
        'auto_received',     true,
        'received_by',       NULL,
        'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
      v_items := jsonb_set(v_items, ARRAY[v_idx::text], v_item || v_patch);
      v_received := v_received + 1;
    END LOOP;

    IF v_received > 0 THEN
      v_meta := jsonb_set(v_meta, ARRAY['item_receipts'], v_items);
      SELECT bool_and(
        (el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL
      ) INTO v_all_done
      FROM jsonb_array_elements(v_items) AS el;

      UPDATE public.expenses SET
        metadata            = v_meta,
        item_receipt_status = CASE WHEN v_all_done THEN 'received' ELSE 'pending' END
      WHERE id = p_expense_id;
    END IF;

  ELSE
    -- legacy singular shape
    v_item := v_meta->'item_receipt';
    IF v_item IS NOT NULL
       AND (v_item->>'resulting_item_id') IS NULL
       AND (v_item->>'cancel_reason') IS NULL THEN
      v_source := v_item->>'matched_source';
      IF v_source IN ('inventory', 'catering_store') THEN
        v_item_id := NULL;
        BEGIN
          v_item_id := (v_item->>'matched_item_id')::bigint;
        EXCEPTION WHEN OTHERS THEN
          v_item_id := NULL;
        END;
        IF v_item_id IS NOT NULL THEN
          v_qty := NULL;
          BEGIN
            v_qty := COALESCE((v_item->>'qty_received')::numeric, (v_item->>'qty')::numeric);
          EXCEPTION WHEN OTHERS THEN
            v_qty := NULL;
          END;
          IF v_qty IS NOT NULL AND v_qty > 0 THEN
            v_unit := v_item->>'unit';
            IF v_source = 'catering_store' THEN
              UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
            ELSE
              UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + v_qty WHERE id = v_item_id;
            END IF;
            IF FOUND THEN
              PERFORM public._stock_mv_purchase(v_source, v_item_id, v_venue, v_qty, v_date, v_unit,
                p_expense_id => p_expense_id, p_expense_line_idx => 0);
              v_patch := jsonb_build_object(
                'resulting_item_id', v_item_id::text,
                'matched_source',    v_source,
                'qty_received',      v_qty,
                'auto_received',     true,
                'received_by',       NULL,
                'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              );
              UPDATE public.expenses SET
                metadata            = jsonb_set(v_meta, ARRAY['item_receipt'], v_item || v_patch),
                item_receipt_status = 'received'
              WHERE id = p_expense_id;
              v_received := 1;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN v_received;
END;
$function$;

CREATE OR REPLACE FUNCTION public.receive_expense_item(p_expense_id integer, p_receipt_index integer, p_item_id bigint, p_qty numeric, p_source text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_meta      jsonb;
  v_has_array boolean;
  v_item      jsonb;
  v_patch     jsonb;
  v_all_done  boolean;
  v_venue     integer;
  v_unit      text;
BEGIN
  IF NOT public.is_receiver() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  IF p_source NOT IN ('inventory', 'catering_store') THEN
    RAISE EXCEPTION 'Invalid source: %', p_source;
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'Received qty must be > 0 (got %)', p_qty;
  END IF;

  SELECT metadata INTO v_meta FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Expense % not found', p_expense_id; END IF;

  v_has_array := jsonb_typeof(v_meta->'item_receipts') = 'array';

  v_patch := jsonb_build_object(
    'resulting_item_id', p_item_id::text,
    'matched_source',    p_source,
    'qty_received',      p_qty,
    'received_by',       auth.uid()::text,
    'received_at',       to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  IF p_source = 'catering_store' THEN
    PERFORM 1 FROM public.catering_store_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'catering_store_items % not found', p_item_id; END IF;
    UPDATE public.catering_store_items SET qty = COALESCE(qty, 0) + p_qty WHERE id = p_item_id;
    SELECT unit INTO v_unit FROM public.catering_store_items WHERE id = p_item_id;
  ELSE
    PERFORM 1 FROM public.inventory_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'inventory_items % not found', p_item_id; END IF;
    UPDATE public.inventory_items SET qty = COALESCE(qty, 0) + p_qty WHERE id = p_item_id;
    SELECT unit INTO v_unit FROM public.inventory_items WHERE id = p_item_id;
  END IF;

  SELECT (CASE WHEN bool_and(venue_id IS NOT NULL) AND count(DISTINCT venue_id) = 1 THEN min(venue_id) ELSE NULL END)
    INTO v_venue FROM public.expense_allocations WHERE expense_id = p_expense_id;
  PERFORM public._stock_mv_purchase(p_source, p_item_id, v_venue, p_qty, (now() AT TIME ZONE 'Asia/Kolkata')::date, v_unit,
    p_expense_id => p_expense_id, p_expense_line_idx => p_receipt_index);

  IF v_has_array THEN
    v_item := v_meta->'item_receipts'->p_receipt_index;
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item at index % in item_receipts', p_receipt_index;
    END IF;
    IF (v_item->>'resulting_item_id') IS NOT NULL OR (v_item->>'cancel_reason') IS NOT NULL THEN
      RAISE EXCEPTION 'Item at index % already resolved', p_receipt_index;
    END IF;

    v_meta := jsonb_set(
      v_meta,
      ARRAY['item_receipts', p_receipt_index::text],
      v_item || v_patch
    );

    SELECT bool_and(
      (el->>'resulting_item_id') IS NOT NULL OR (el->>'cancel_reason') IS NOT NULL
    ) INTO v_all_done
    FROM jsonb_array_elements(v_meta->'item_receipts') AS el;

    UPDATE public.expenses SET
      metadata            = v_meta,
      item_receipt_status = CASE WHEN v_all_done THEN 'received' ELSE 'pending' END
    WHERE id = p_expense_id;
  ELSE
    IF p_receipt_index <> 0 THEN
      RAISE EXCEPTION 'Legacy singular receipt only accepts index 0 (got %)', p_receipt_index;
    END IF;
    v_item := v_meta->'item_receipt';
    IF v_item IS NULL THEN
      RAISE EXCEPTION 'No item_receipt on expense %', p_expense_id;
    END IF;
    UPDATE public.expenses SET
      metadata            = jsonb_set(v_meta, ARRAY['item_receipt'], v_item || v_patch),
      item_receipt_status = 'received'
    WHERE id = p_expense_id;
  END IF;
END;
$function$;

-- ═══════════════════════════════════════════════════════════════════════
-- E. Backfill (is_backfill = true) -- the three in-scope types, from
--    existing records. Nothing here moves any allocation; section F and G
--    reconcile the result against what's actually in venue_allocations/
--    cs_venue_allocations today.
-- ═══════════════════════════════════════════════════════════════════════

-- Purchase order lines: received_at IS NOT NULL covers received,
-- pending_return and returned alike (a line can only reach those later
-- statuses by having passed through received first), matching
-- auto_bump_inventory's own COALESCE(actual_qty, qty_ordered) exactly.
-- No return/reversal row -- confirmed live qty never reverses on return
-- either.
INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, line_unit, unit_mismatch, po_item_id, is_backfill)
SELECT
  poi._source, poi.item_id, NULL, 'purchase', COALESCE(poi.actual_qty, poi.qty_ordered),
  (poi.received_at AT TIME ZONE 'Asia/Kolkata')::date, poi.unit,
  (u.cat_unit IS NOT NULL AND poi.unit IS NOT NULL AND lower(trim(u.cat_unit)) IS DISTINCT FROM lower(trim(poi.unit))),
  poi.id, true
FROM public.purchase_order_items poi
LEFT JOIN LATERAL (
  SELECT (CASE WHEN poi._source = 'catering_store'
               THEN (SELECT unit FROM public.catering_store_items WHERE id = poi.item_id)
               ELSE (SELECT unit FROM public.inventory_items WHERE id = poi.item_id) END) AS cat_unit
) u ON true
WHERE poi.received_at IS NOT NULL
  AND poi._source IN ('inventory', 'catering_store')
  AND poi.item_id IS NOT NULL
  AND COALESCE(poi.actual_qty, poi.qty_ordered) > 0
ON CONFLICT DO NOTHING;

-- Expense item_receipts[] lines: resolved, matched and not cancelled. The
-- legacy singular item_receipt shape is not backfilled (smaller, older
-- path) -- any such expense simply shows up as Unreconciled, same as every
-- other out-of-scope path.
WITH exp_venue AS (
  SELECT expense_id, (CASE WHEN bool_and(venue_id IS NOT NULL) AND count(DISTINCT venue_id) = 1 THEN min(venue_id) ELSE NULL END) AS venue_id
  FROM public.expense_allocations GROUP BY expense_id
)
-- A line only has a movement to backfill once it's actually been received --
-- cancel_expense_item_receipt's own "already resolved" check (above) treats
-- resulting_item_id IS NOT NULL as exactly that signal, matched_item_id
-- alone just means a catalog item was suggested/matched, not received yet.
-- resulting_item_id also wins over matched_item_id when both are present:
-- receive_expense_item lets the receiver pick a different item than the one
-- originally matched (ItemReceipts.jsx), and only resulting_item_id reflects
-- what was actually credited.
INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, line_unit, unit_mismatch, expense_id, expense_line_idx, is_backfill)
SELECT
  ir.value->>'matched_source' AS item_source,
  COALESCE((ir.value->>'resulting_item_id')::bigint, (ir.value->>'matched_item_id')::bigint) AS item_id,
  ev.venue_id,
  'purchase',
  COALESCE((ir.value->>'qty_received')::numeric, (ir.value->>'qty')::numeric),
  (COALESCE(NULLIF(ir.value->>'received_at', '')::timestamptz, e.created_at) AT TIME ZONE 'Asia/Kolkata')::date,
  ir.value->>'unit',
  false,
  e.id,
  (ir.ordinality - 1)::integer,
  true
FROM public.expenses e
CROSS JOIN LATERAL jsonb_array_elements(e.metadata->'item_receipts') WITH ORDINALITY AS ir(value, ordinality)
LEFT JOIN exp_venue ev ON ev.expense_id = e.id
WHERE e.deleted_at IS NULL
  AND e.metadata ? 'item_receipts'
  AND jsonb_typeof(e.metadata->'item_receipts') = 'array'
  AND (ir.value->>'resulting_item_id') IS NOT NULL
  AND (ir.value->>'matched_source') IN ('inventory', 'catering_store')
  AND (ir.value->>'cancel_reason') IS NULL
  AND COALESCE((ir.value->>'qty_received')::numeric, (ir.value->>'qty')::numeric, 0) > 0
ON CONFLICT DO NOTHING;

-- Every existing requisition, rebuilt from its current lines (uses the
-- venue backfilled in section B where one was found).
DO $backfill_req$
BEGIN
  PERFORM public._stock_mv_sync_requisition(id, true) FROM public.store_requisitions;
END
$backfill_req$;

-- Every existing fulfilled/reversed transfer.
INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id, is_backfill)
SELECT sti.item_source, sti.item_id, st.from_venue_id, 'transfer', 'out', -sti.qty, st.posted_on, sti.unit, st.to_venue_id, st.id, sti.id, true
FROM public.store_transfer_items sti JOIN public.store_transfers st ON st.id = sti.store_transfer_id
WHERE st.status IN ('fulfilled', 'reversed') AND st.posted_on IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id, is_backfill)
SELECT sti.item_source, sti.item_id, st.to_venue_id, 'transfer', 'in', sti.qty, st.posted_on, sti.unit, st.from_venue_id, st.id, sti.id, true
FROM public.store_transfer_items sti JOIN public.store_transfers st ON st.id = sti.store_transfer_id
WHERE st.status IN ('fulfilled', 'reversed') AND st.posted_on IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, is_reversal, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id, is_backfill)
SELECT sti.item_source, sti.item_id, st.from_venue_id, 'transfer', 'out', true, sti.qty, st.reversed_on, sti.unit, st.to_venue_id, st.id, sti.id, true
FROM public.store_transfer_items sti JOIN public.store_transfers st ON st.id = sti.store_transfer_id
WHERE st.status = 'reversed' AND st.reversed_on IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, leg, is_reversal, qty, business_date, line_unit, counterparty_venue_id, store_transfer_id, store_transfer_item_id, is_backfill)
SELECT sti.item_source, sti.item_id, st.to_venue_id, 'transfer', 'in', true, -sti.qty, st.reversed_on, sti.unit, st.from_venue_id, st.id, sti.id, true
FROM public.store_transfer_items sti JOIN public.store_transfers st ON st.id = sti.store_transfer_id
WHERE st.status = 'reversed' AND st.reversed_on IS NOT NULL
ON CONFLICT DO NOTHING;

-- ═══════════════════════════════════════════════════════════════════════
-- F. One-time allocation drift fix. Store Requisition is only now starting
--    to draw down allocations (section D); every requisition it already
--    posted before today left allocations above the catalog qty. For each
--    item where that's true, drain the excess from whichever venues its
--    backfilled requisition movements say actually consumed it -- capped
--    automatically by _stock_alloc_adjust's own "drain what's there, never
--    go negative" behaviour, so this can never over-correct. Anything that
--    can't be tied to a venue is left exactly where it is; the Unassigned
--    bucket's live formula (qty - Σalloc) then reports it as a negative
--    figure, which is an honest answer, not a hidden one.
-- ═══════════════════════════════════════════════════════════════════════
DO $drift_fix$
DECLARE
  v_item record;
  v_venue record;
  v_excess numeric;
  v_applied numeric;
BEGIN
  FOR v_item IN
    SELECT i.id AS item_id, i.qty AS catalog_qty, COALESCE(SUM(va.qty), 0) AS alloc_sum
    FROM public.inventory_items i
    LEFT JOIN public.venue_allocations va ON va.item_id = i.id
    GROUP BY i.id, i.qty
    HAVING COALESCE(SUM(va.qty), 0) > GREATEST(i.qty, 0)
  LOOP
    v_excess := v_item.alloc_sum - GREATEST(v_item.catalog_qty, 0);
    FOR v_venue IN
      SELECT sm.venue_id, SUM(-sm.qty) AS req_total
      FROM public.stock_movements sm
      WHERE sm.item_source = 'inventory' AND sm.item_id = v_item.item_id
        AND sm.movement_type = 'requisition' AND sm.venue_id IS NOT NULL
      GROUP BY sm.venue_id
      HAVING SUM(-sm.qty) > 0
      ORDER BY sm.venue_id
    LOOP
      EXIT WHEN v_excess <= 0;
      v_applied := -public._stock_alloc_adjust('inventory', v_item.item_id, v_venue.venue_id, -LEAST(v_excess, v_venue.req_total));
      v_excess := v_excess - v_applied;
    END LOOP;
  END LOOP;

  FOR v_item IN
    SELECT c.id AS item_id, COALESCE(c.qty, 0) AS catalog_qty, COALESCE(SUM(csa.qty), 0) AS alloc_sum
    FROM public.catering_store_items c
    LEFT JOIN public.cs_venue_allocations csa ON csa.item_id = c.id
    GROUP BY c.id, c.qty
    HAVING COALESCE(SUM(csa.qty), 0) > GREATEST(COALESCE(c.qty, 0), 0)
  LOOP
    v_excess := v_item.alloc_sum - GREATEST(v_item.catalog_qty, 0);
    FOR v_venue IN
      SELECT sm.venue_id, SUM(-sm.qty) AS req_total
      FROM public.stock_movements sm
      WHERE sm.item_source = 'catering_store' AND sm.item_id = v_item.item_id
        AND sm.movement_type = 'requisition' AND sm.venue_id IS NOT NULL
      GROUP BY sm.venue_id
      HAVING SUM(-sm.qty) > 0
      ORDER BY sm.venue_id
    LOOP
      EXIT WHEN v_excess <= 0;
      v_applied := -public._stock_alloc_adjust('catering_store', v_item.item_id, v_venue.venue_id, -LEAST(v_excess, v_venue.req_total));
      v_excess := v_excess - v_applied;
    END LOOP;
  END LOOP;
END
$drift_fix$;

-- ═══════════════════════════════════════════════════════════════════════
-- G. Opening/balancing rows -- one per (item, venue) [including the
--    Unassigned/NULL bucket], dated the day before the earliest backfilled
--    movement (or today if there is none), equal to live minus everything
--    already posted above. After this runs, computed closing == live for
--    every item and venue -- any gap from here forward is exactly what an
--    out-of-scope path (manual edit, merge, issue-from-stock, FnB event
--    close, receive-as-new) changed.
-- ═══════════════════════════════════════════════════════════════════════
DO $opening$
DECLARE
  v_min_date date;
  v_open_date date;
BEGIN
  SELECT MIN(business_date) INTO v_min_date FROM public.stock_movements;
  v_open_date := COALESCE(v_min_date - 1, (now() AT TIME ZONE 'Asia/Kolkata')::date);

  -- FULL OUTER JOIN, not a plain GROUP BY over venue_allocations alone: a
  -- venue can hold backfilled requisition/transfer movements for an item
  -- without ever having an allocation row (drained to zero and deleted, or
  -- never allocated there in the first place) -- that venue still needs a
  -- balancing row or its computed closing (non-zero) would never match its
  -- live figure (zero) right after this migration.
  INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, is_backfill)
  SELECT 'inventory', t.item_id, t.venue_id, 'opening', t.diff, v_open_date, true
  FROM (
    SELECT COALESCE(va.item_id, sm.item_id) AS item_id, COALESCE(va.venue_id, sm.venue_id) AS venue_id,
           COALESCE(va.alloc_sum, 0) - COALESCE(sm.sm_sum, 0) AS diff
    FROM (SELECT item_id, venue_id, SUM(qty) AS alloc_sum FROM public.venue_allocations GROUP BY item_id, venue_id) va
    FULL OUTER JOIN (
      SELECT item_id, venue_id, SUM(qty) AS sm_sum FROM public.stock_movements
      WHERE item_source = 'inventory' AND venue_id IS NOT NULL GROUP BY item_id, venue_id
    ) sm ON sm.item_id = va.item_id AND sm.venue_id = va.venue_id
  ) t
  WHERE t.diff <> 0;

  -- FULL OUTER JOIN here too, not a plain loop over inventory_items: item_id
  -- has no FK to the catalog (by convention, since it can point into either
  -- catalog table -- 00073), so a since-deleted catalog item can still have
  -- backfilled Unassigned movements from its old purchase/requisition
  -- history. A loop over inventory_items alone would never visit that
  -- item_id and never balance it -- confirmed live (two items' worth of
  -- stray Unassigned balance found post-migration, both already gone from
  -- inventory_items).
  INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, is_backfill)
  SELECT 'inventory', t.item_id, NULL, 'opening', t.diff, v_open_date, true
  FROM (
    SELECT COALESCE(i.id, sm.item_id) AS item_id,
           COALESCE(i.live, 0) - COALESCE(sm.sm_sum, 0) AS diff
    FROM (
      SELECT id, (qty - COALESCE((SELECT SUM(va.qty) FROM public.venue_allocations va WHERE va.item_id = inventory_items.id), 0)) AS live
      FROM public.inventory_items
    ) i
    FULL OUTER JOIN (
      SELECT item_id, SUM(qty) AS sm_sum FROM public.stock_movements
      WHERE item_source = 'inventory' AND venue_id IS NULL GROUP BY item_id
    ) sm ON sm.item_id = i.id
  ) t
  WHERE t.diff <> 0;

  INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, is_backfill)
  SELECT 'catering_store', t.item_id, t.venue_id, 'opening', t.diff, v_open_date, true
  FROM (
    SELECT COALESCE(csa.item_id, sm.item_id) AS item_id, COALESCE(csa.venue_id, sm.venue_id) AS venue_id,
           COALESCE(csa.alloc_sum, 0) - COALESCE(sm.sm_sum, 0) AS diff
    FROM (SELECT item_id, venue_id, SUM(qty) AS alloc_sum FROM public.cs_venue_allocations GROUP BY item_id, venue_id) csa
    FULL OUTER JOIN (
      SELECT item_id, venue_id, SUM(qty) AS sm_sum FROM public.stock_movements
      WHERE item_source = 'catering_store' AND venue_id IS NOT NULL GROUP BY item_id, venue_id
    ) sm ON sm.item_id = csa.item_id AND sm.venue_id = csa.venue_id
  ) t
  WHERE t.diff <> 0;

  -- Same FULL OUTER JOIN reasoning as the inventory Unassigned block above.
  INSERT INTO public.stock_movements (item_source, item_id, venue_id, movement_type, qty, business_date, is_backfill)
  SELECT 'catering_store', t.item_id, NULL, 'opening', t.diff, v_open_date, true
  FROM (
    SELECT COALESCE(c.id, sm.item_id) AS item_id,
           COALESCE(c.live, 0) - COALESCE(sm.sm_sum, 0) AS diff
    FROM (
      SELECT id, (COALESCE(qty, 0) - COALESCE((SELECT SUM(csa.qty) FROM public.cs_venue_allocations csa WHERE csa.item_id = catering_store_items.id), 0)) AS live
      FROM public.catering_store_items
    ) c
    FULL OUTER JOIN (
      SELECT item_id, SUM(qty) AS sm_sum FROM public.stock_movements
      WHERE item_source = 'catering_store' AND venue_id IS NULL GROUP BY item_id
    ) sm ON sm.item_id = c.id
  ) t
  WHERE t.diff <> 0;
END
$opening$;

-- ═══════════════════════════════════════════════════════════════════════
-- H. Read side.
-- ═══════════════════════════════════════════════════════════════════════

-- Live stock per (item, venue), including the Unassigned (NULL venue)
-- bucket. Internal only -- read exclusively through the RPCs below.
CREATE OR REPLACE VIEW public.v_stock_live AS
SELECT 'inventory'::text AS item_source, va.item_id, va.venue_id, SUM(va.qty)::numeric AS live_qty
FROM public.venue_allocations va GROUP BY va.item_id, va.venue_id
UNION ALL
SELECT 'inventory'::text, i.id, NULL::integer,
       (i.qty - COALESCE(a.alloc_sum, 0))::numeric
FROM public.inventory_items i
LEFT JOIN (SELECT item_id, SUM(qty) AS alloc_sum FROM public.venue_allocations GROUP BY item_id) a ON a.item_id = i.id
WHERE (i.qty - COALESCE(a.alloc_sum, 0)) <> 0
UNION ALL
SELECT 'catering_store'::text, csa.item_id, csa.venue_id, SUM(csa.qty)
FROM public.cs_venue_allocations csa GROUP BY csa.item_id, csa.venue_id
UNION ALL
SELECT 'catering_store'::text, c.id, NULL::integer,
       (COALESCE(c.qty, 0) - COALESCE(ca.alloc_sum, 0))
FROM public.catering_store_items c
LEFT JOIN (SELECT item_id, SUM(qty) AS alloc_sum FROM public.cs_venue_allocations GROUP BY item_id) ca ON ca.item_id = c.id
WHERE (COALESCE(c.qty, 0) - COALESCE(ca.alloc_sum, 0)) <> 0;
REVOKE ALL ON public.v_stock_live FROM PUBLIC, authenticated, anon;

-- Opening/In/Out/Transfers/Closing for a date range, one already-aggregated,
-- already-filtered, already-paginated row per item (with a per-venue jsonb
-- breakdown alongside it). "As of today" is rpc_stock_summary(today, today),
-- reading closing. `other` catches any movement_type the report doesn't have
-- its own column for (today, only 'opening' rows can land here if they fall
-- inside the chosen range) so a future movement_type never silently
-- disappears from the total. Every OUT column name below (item_source,
-- item_id, unit, opening, closing, etc.) is also a real column name on
-- tables this function reads from -- exactly the shape that caused the
-- ambiguous-column bug fixed in 00312 -- so every reference to one of these
-- names anywhere in this body is qualified with its CTE/table alias;
-- there are deliberately no bare column references here.
CREATE OR REPLACE FUNCTION public.rpc_stock_summary(
  p_from date,
  p_to date,
  p_venue_filter_active boolean DEFAULT false,
  p_venue_ids integer[] DEFAULT '{}'::integer[],
  p_include_unassigned boolean DEFAULT true,
  p_dept_names text[] DEFAULT NULL,
  p_cat_names text[] DEFAULT NULL,
  p_hide_zero boolean DEFAULT true,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0,
  p_subcat_names text[] DEFAULT NULL,
  p_search text DEFAULT NULL
)
RETURNS TABLE(
  item_source text, item_id bigint, item_name text, image_path text, unit text, dept text, cat text, subcat text,
  opening numeric, purchase_in numeric, req_out numeric, transfer_in numeric, transfer_out numeric, other numeric,
  closing numeric, live_qty numeric, rate_paise bigint,
  venues jsonb, total_count bigint, grand_total_paise bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
STABLE
AS $function$
BEGIN
  IF NOT user_can('finance.ledgers.inventory') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

  RETURN QUERY
  WITH keys AS (
    SELECT DISTINCT sm.item_source, sm.item_id, sm.venue_id
    FROM public.stock_movements sm
    WHERE NOT p_venue_filter_active
       OR sm.venue_id = ANY(p_venue_ids)
       OR (sm.venue_id IS NULL AND p_include_unassigned)
    UNION
    SELECT vl.item_source, vl.item_id, vl.venue_id
    FROM public.v_stock_live vl
    WHERE NOT p_venue_filter_active
       OR vl.venue_id = ANY(p_venue_ids)
       OR (vl.venue_id IS NULL AND p_include_unassigned)
  ),
  opening_sums AS (
    SELECT sm.item_source, sm.item_id, sm.venue_id, SUM(sm.qty) AS amt
    FROM public.stock_movements sm
    WHERE sm.business_date < p_from
      AND (NOT p_venue_filter_active
           OR sm.venue_id = ANY(p_venue_ids)
           OR (sm.venue_id IS NULL AND p_include_unassigned))
    GROUP BY sm.item_source, sm.item_id, sm.venue_id
  ),
  period_agg AS (
    SELECT sm.item_source, sm.item_id, sm.venue_id,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'purchase') AS purchase_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'requisition') AS req_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'transfer' AND sm.leg = 'in') AS transfer_in_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type = 'transfer' AND sm.leg = 'out') AS transfer_out_amt,
      SUM(sm.qty) FILTER (WHERE sm.movement_type NOT IN ('purchase', 'requisition', 'transfer')) AS other_amt,
      SUM(sm.qty) AS net_amt
    FROM public.stock_movements sm
    WHERE sm.business_date BETWEEN p_from AND p_to
      AND (NOT p_venue_filter_active
           OR sm.venue_id = ANY(p_venue_ids)
           OR (sm.venue_id IS NULL AND p_include_unassigned))
    GROUP BY sm.item_source, sm.item_id, sm.venue_id
  ),
  -- One row per (item, venue) in scope -- feeds both the item-level rollup
  -- below and the per-item venue breakdown jsonb, computed once.
  venue_rows AS (
    SELECT
      k.item_source AS vr_item_source, k.item_id AS vr_item_id, k.venue_id AS vr_venue_id,
      COALESCE(os.amt, 0) AS vr_opening,
      COALESCE(pa.purchase_amt, 0) AS vr_purchase_in,
      COALESCE(-pa.req_amt, 0) AS vr_req_out,
      COALESCE(pa.transfer_in_amt, 0) AS vr_transfer_in,
      COALESCE(-pa.transfer_out_amt, 0) AS vr_transfer_out,
      COALESCE(pa.other_amt, 0) AS vr_other,
      COALESCE(os.amt, 0) + COALESCE(pa.net_amt, 0) AS vr_closing,
      COALESCE(vl.live_qty, 0) AS vr_live_qty
    FROM keys k
    LEFT JOIN opening_sums os ON os.item_source = k.item_source AND os.item_id = k.item_id AND os.venue_id IS NOT DISTINCT FROM k.venue_id
    LEFT JOIN period_agg pa ON pa.item_source = k.item_source AND pa.item_id = k.item_id AND pa.venue_id IS NOT DISTINCT FROM k.venue_id
    LEFT JOIN public.v_stock_live vl ON vl.item_source = k.item_source AND vl.item_id = k.item_id AND vl.venue_id IS NOT DISTINCT FROM k.venue_id
  ),
  item_level AS (
    SELECT
      vr.vr_item_source AS il_item_source, vr.vr_item_id AS il_item_id,
      SUM(vr.vr_opening) AS il_opening,
      SUM(vr.vr_purchase_in) AS il_purchase_in,
      SUM(vr.vr_req_out) AS il_req_out,
      SUM(vr.vr_transfer_in) AS il_transfer_in,
      SUM(vr.vr_transfer_out) AS il_transfer_out,
      SUM(vr.vr_other) AS il_other,
      SUM(vr.vr_closing) AS il_closing,
      SUM(vr.vr_live_qty) AS il_live_qty
    FROM venue_rows vr
    GROUP BY vr.vr_item_source, vr.vr_item_id
  ),
  item_meta AS (
    SELECT 'inventory'::text AS im_item_source, i.id AS im_item_id, i.name AS im_name, i.unit AS im_unit,
      CASE WHEN sd.id IS NULL THEN 'Unassigned' ELSE COALESCE(sd.code || ' — ', '') || sd.name END AS im_dept,
      COALESCE(c.name, 'Uncategorized') AS im_cat,
      COALESCE(sc.name, 'Uncategorized') AS im_subcat,
      i.image_path AS im_image_path
    FROM public.inventory_items i
    LEFT JOIN public.categories c ON c.id = i.category_id
    LEFT JOIN public.sub_departments sd ON sd.id = c.sub_department_id
    LEFT JOIN public.sub_categories sc ON sc.id = i.sub_category_id
    UNION ALL
    SELECT 'catering_store'::text, cs.id, cs.name, cs.unit,
      CASE WHEN sd2.id IS NULL THEN 'Unassigned' ELSE COALESCE(sd2.code || ' — ', '') || sd2.name END,
      COALESCE(c2.name, 'Uncategorized'),
      COALESCE(sc2.name, 'Uncategorized'),
      cs.image_path
    FROM public.catering_store_items cs
    LEFT JOIN public.categories c2 ON c2.id = cs.category_id
    LEFT JOIN public.sub_departments sd2 ON sd2.id = c2.sub_department_id
    LEFT JOIN public.sub_categories sc2 ON sc2.id = cs.sub_category_id
  ),
  base AS (
    SELECT
      il.il_item_source AS b_item_source, il.il_item_id AS b_item_id,
      COALESCE(im.im_name, '(item #' || il.il_item_id || ')') AS b_name,
      im.im_image_path AS b_image_path,
      COALESCE(im.im_unit, '') AS b_unit,
      COALESCE(im.im_dept, 'Unassigned') AS b_dept,
      COALESCE(im.im_cat, 'Uncategorized') AS b_cat,
      COALESCE(im.im_subcat, 'Uncategorized') AS b_subcat,
      il.il_opening AS b_opening, il.il_purchase_in AS b_purchase_in, il.il_req_out AS b_req_out,
      il.il_transfer_in AS b_transfer_in, il.il_transfer_out AS b_transfer_out, il.il_other AS b_other,
      il.il_closing AS b_closing, il.il_live_qty AS b_live_qty
    FROM item_level il
    LEFT JOIN item_meta im ON im.im_item_source = il.il_item_source AND im.im_item_id = il.il_item_id
  ),
  filtered AS (
    SELECT b.* FROM base b
    WHERE (p_dept_names IS NULL OR array_length(p_dept_names, 1) IS NULL OR b.b_dept = ANY(p_dept_names))
      AND (p_cat_names IS NULL OR array_length(p_cat_names, 1) IS NULL OR b.b_cat = ANY(p_cat_names))
      AND (p_subcat_names IS NULL OR array_length(p_subcat_names, 1) IS NULL OR b.b_subcat = ANY(p_subcat_names))
      AND (p_search IS NULL OR p_search = '' OR b.b_name ILIKE '%' || p_search || '%')
      AND (NOT p_hide_zero OR (
        b.b_opening <> 0 OR b.b_purchase_in <> 0 OR b.b_req_out <> 0 OR b.b_transfer_in <> 0
        OR b.b_transfer_out <> 0 OR b.b_other <> 0 OR b.b_closing <> 0 OR b.b_live_qty <> 0
      ))
  ),
  -- fn_item_latest_rate's own full scan of v_item_purchase_history (see
  -- 00315) happens once here regardless of how many items are in
  -- `filtered` -- computing the rate for every filtered item (needed for
  -- an accurate grand total across the whole filtered set, not just this
  -- page) costs the same one scan as computing it for only the page would.
  item_rates AS (
    SELECT f.b_item_source AS r_item_source, f.b_item_id AS r_item_id,
      COALESCE(vph_best.rate_paise, sb_best.rate_paise,
               (CASE WHEN f.b_item_source = 'catering_store' THEN cs2.rate_paise ELSE inv2.rate_paise END)) AS r_rate_paise
    FROM filtered f
    LEFT JOIN (
      SELECT DISTINCT ON (v.item_source, v.item_id) v.item_source AS vph_item_source, v.item_id AS vph_item_id, v.rate_paise
      FROM public.v_item_purchase_history v
      WHERE v.rate_paise IS NOT NULL
      ORDER BY v.item_source, v.item_id, v.txn_date DESC NULLS LAST, v.logged_at DESC NULLS LAST, v.source_id DESC
    ) vph_best ON vph_best.vph_item_source = f.b_item_source AND vph_best.vph_item_id = f.b_item_id
    LEFT JOIN (
      SELECT DISTINCT ON (sb.item_source, sb.item_id) sb.item_source AS sb_item_source, sb.item_id AS sb_item_id, sb.rate_paise
      FROM public.stock_batches sb
      WHERE sb.rate_paise IS NOT NULL
      ORDER BY sb.item_source, sb.item_id, sb.created_at DESC
    ) sb_best ON sb_best.sb_item_source = f.b_item_source AND sb_best.sb_item_id = f.b_item_id
    LEFT JOIN public.catering_store_items cs2 ON f.b_item_source = 'catering_store' AND cs2.id = f.b_item_id
    LEFT JOIN public.inventory_items inv2 ON f.b_item_source = 'inventory' AND inv2.id = f.b_item_id
  ),
  counted AS (
    SELECT
      f.*, ir.r_rate_paise AS c_rate_paise,
      COUNT(*) OVER() AS c_total_count,
      -- closing is numeric (fractional qty) and rate_paise is bigint, so
      -- their product and its SUM are numeric -- cast to match the
      -- declared bigint OUT column, or this raises 42804 at call time
      -- (CREATE FUNCTION itself does not type-check a RETURN QUERY body).
      ROUND(SUM(f.b_closing * COALESCE(ir.r_rate_paise, 0)) OVER())::bigint AS c_grand_total_paise
    FROM filtered f
    LEFT JOIN item_rates ir ON ir.r_item_source = f.b_item_source AND ir.r_item_id = f.b_item_id
  ),
  paged AS (
    SELECT * FROM counted
    ORDER BY counted.b_name
    LIMIT p_limit OFFSET p_offset
  ),
  page_venues AS (
    SELECT vr.vr_item_source AS pv_item_source, vr.vr_item_id AS pv_item_id,
      jsonb_agg(jsonb_build_object('venue_id', vr.vr_venue_id, 'closing', vr.vr_closing, 'live_qty', vr.vr_live_qty) ORDER BY vr.vr_venue_id NULLS FIRST) AS pv_venues
    FROM venue_rows vr
    WHERE EXISTS (SELECT 1 FROM paged p WHERE p.b_item_source = vr.vr_item_source AND p.b_item_id = vr.vr_item_id)
    GROUP BY vr.vr_item_source, vr.vr_item_id
  )
  SELECT
    p.b_item_source, p.b_item_id, p.b_name, p.b_image_path, p.b_unit, p.b_dept, p.b_cat, p.b_subcat,
    p.b_opening, p.b_purchase_in, p.b_req_out, p.b_transfer_in, p.b_transfer_out, p.b_other, p.b_closing, p.b_live_qty,
    p.c_rate_paise,
    COALESCE(pv.pv_venues, '[]'::jsonb),
    p.c_total_count,
    p.c_grand_total_paise
  FROM paged p
  LEFT JOIN page_venues pv ON pv.pv_item_source = p.b_item_source AND pv.pv_item_id = p.b_item_id
  ORDER BY p.b_name;
END;
$function$;

-- Drill-down: every movement for one item (optionally scoped to one venue)
-- within a date range, for the "Stock movements" list next to an item's
-- existing Purchase history.
CREATE OR REPLACE FUNCTION public.rpc_stock_item_movements(p_source text, p_item_id bigint, p_from date, p_to date, p_venue_id integer DEFAULT NULL)
RETURNS TABLE(
  id bigint, movement_type text, leg text, is_reversal boolean, qty numeric, business_date date,
  venue_id integer, counterparty_venue_id integer, line_unit text, unit_mismatch boolean, is_backfill boolean,
  store_requisition_id bigint, store_transfer_id bigint, po_item_id uuid, expense_id bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
STABLE
AS $function$
BEGIN
  IF NOT user_can('finance.ledgers.inventory') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;

  RETURN QUERY
  SELECT sm.id, sm.movement_type, sm.leg, sm.is_reversal, sm.qty, sm.business_date,
         sm.venue_id, sm.counterparty_venue_id, sm.line_unit, sm.unit_mismatch, sm.is_backfill,
         sm.store_requisition_id, sm.store_transfer_id, sm.po_item_id, sm.expense_id
  FROM public.stock_movements sm
  WHERE sm.item_source = p_source AND sm.item_id = p_item_id
    AND sm.business_date BETWEEN p_from AND p_to
    AND (p_venue_id IS NULL OR sm.venue_id IS NOT DISTINCT FROM p_venue_id)
  ORDER BY sm.business_date, sm.id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
