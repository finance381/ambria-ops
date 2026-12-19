-- Ordering Sheet: splits a KIT-Purchase expense's purchased items across the
-- kitchen's 7 serving sections (Chinese/Conti/Indian/Tandoor/Halwai(Sweet)/
-- Chaat/F&B), for one function, before they're converted into a Store
-- Requisition (which actually moves the stock out per station). Chain is
-- Expense (stock in) -> Ordering Sheet (which station gets what) -> Store
-- Requisition (stock out per station) -- see the finalized feature plan.
--
-- Row derivation is server-side (this migration's _derive_ordering_sheet_lines),
-- reading the expense's own metadata->'item_receipts' -- the client only ever
-- sends section quantities, never the row list itself, so a sheet can't drift
-- from what was actually purchased.
--
-- Sanity-check assumptions this migration depends on, cross-checked against a
-- live-DB read (see the feature plan's Step 0):
--   1) Exactly one expense_sub_types row name = 'KIT-Purchase' is the
--      sub-type this feature gates on (guarded DO block below -- raises if 0
--      or >1 match, rather than silently tagging the wrong row). NOT an
--      ILIKE 'KIT%' match -- every sub-type under "KIT Expenses (Kitchen)" is
--      named KIT-<something> (KIT-Housekeeping, KIT-Laundry, KIT-Salary, 18
--      rows total on the live DB), so a 'KIT%' wildcard would tag all of them.
--   2) departments.name = 'Catering' has sub_departments named 'Kitchen' and
--      'Beverages' -- both already proven live by fn_fnb_store_requisition_sync
--      (00169), which resolves them by these exact names today.

ALTER TABLE public.expense_sub_types
  ADD COLUMN IF NOT EXISTS ordering_sheet_enabled boolean NOT NULL DEFAULT false;

DO $enable$
DECLARE
  v_count int;
  v_id bigint;
BEGIN
  SELECT count(*) INTO v_count FROM public.expense_sub_types WHERE name = 'KIT-Purchase';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one expense_sub_types row named ''KIT-Purchase'' to enable Ordering Sheets on, found %. Fix this migration''s match before applying.', v_count;
  END IF;
  SELECT id INTO v_id FROM public.expense_sub_types WHERE name = 'KIT-Purchase';
  UPDATE public.expense_sub_types SET ordering_sheet_enabled = true WHERE id = v_id;
END
$enable$;

CREATE TABLE IF NOT EXISTS public.ordering_sheets (
  id bigserial PRIMARY KEY,
  expense_id bigint NOT NULL UNIQUE REFERENCES public.expenses(id),
  venue_id integer NOT NULL REFERENCES public.venues(id),
  sheet_date date NOT NULL,
  -- The function this purchase's consumption is actually for -- optional,
  -- snapshotted (function_label) so the sheet still reads sensibly even if
  -- the linked event is later merged/renamed.
  event_id bigint REFERENCES public.events(id) ON DELETE SET NULL,
  function_date date,
  function_label text,
  slip_no text,
  remarks text,
  created_by uuid REFERENCES public.profiles(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES public.profiles(id),
  updated_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ordering_sheets_event ON public.ordering_sheets (event_id);
CREATE INDEX IF NOT EXISTS idx_ordering_sheets_venue_date ON public.ordering_sheets (venue_id, sheet_date);

CREATE TABLE IF NOT EXISTS public.ordering_sheet_lines (
  id bigserial PRIMARY KEY,
  ordering_sheet_id bigint NOT NULL REFERENCES public.ordering_sheets(id) ON DELETE CASCADE,
  item_source text CHECK (item_source IN ('inventory', 'catering_store')),  -- NULL: unresolved "new" item, not yet received
  item_id bigint,          -- no FK: points into either item table (same convention as store_requisition_items, 00073); NULL when unresolved
  item_name text NOT NULL, -- snapshot -- the catalog item's own name can change later
  unit text,
  category_name text,      -- snapshot, for light grouping only when the expense spans >1 category
  purchased_qty numeric NOT NULL DEFAULT 0,
  rate_paise bigint NOT NULL DEFAULT 0,
  sort_order int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ordering_sheet_lines_sheet ON public.ordering_sheet_lines (ordering_sheet_id);
-- Duplicate purchases of the SAME resolved catalog item merge into one line
-- (see the derive function below) -- enforced here too, so a concurrent save
-- can't insert two rows for the same item. An unresolved ("new") item has no
-- item_id to key on; its own merge (by name) is enforced only by the derive
-- function, same as every other screen that can't FK a not-yet-real item.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ordering_sheet_lines_resolved_unique
  ON public.ordering_sheet_lines (ordering_sheet_id, item_source, item_id) WHERE item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.ordering_sheet_line_qtys (
  line_id bigint NOT NULL REFERENCES public.ordering_sheet_lines(id) ON DELETE CASCADE,
  -- The Ordering Sheet's own 7-way split -- distinct from
  -- store_requisition_dept_rows.section's 9-value kitchen-section picklist:
  -- 'F&B' here means Catering -> Beverages at conversion time and carries no
  -- kitchen section tag at all (same as how Fnbapp's Beverages station syncs
  -- today, 00169) -- it's kept as its own value here purely as an allocation
  -- bucket in the sheet's own UI.
  section text NOT NULL CHECK (section IN ('Chinese', 'Conti', 'Indian', 'Tandoor', 'Halwai', 'Chaat', 'F&B')),
  qty numeric NOT NULL CHECK (qty > 0),
  PRIMARY KEY (line_id, section)
);

CREATE TABLE IF NOT EXISTS public.ordering_sheet_requisitions (
  ordering_sheet_id bigint NOT NULL REFERENCES public.ordering_sheets(id) ON DELETE CASCADE,
  store_requisition_id bigint NOT NULL REFERENCES public.store_requisitions(id) ON DELETE CASCADE,
  created_by uuid REFERENCES public.profiles(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ordering_sheet_id, store_requisition_id)
);

ALTER TABLE public.ordering_sheets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ordering_sheet_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ordering_sheet_line_qtys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ordering_sheet_requisitions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS os_select ON public.ordering_sheets;
CREATE POLICY os_select ON public.ordering_sheets FOR SELECT USING (user_can('procurement.ordering_sheets'));
DROP POLICY IF EXISTS os_lines_select ON public.ordering_sheet_lines;
CREATE POLICY os_lines_select ON public.ordering_sheet_lines FOR SELECT USING (user_can('procurement.ordering_sheets'));
DROP POLICY IF EXISTS os_qtys_select ON public.ordering_sheet_line_qtys;
CREATE POLICY os_qtys_select ON public.ordering_sheet_line_qtys FOR SELECT USING (user_can('procurement.ordering_sheets'));
DROP POLICY IF EXISTS os_reqs_select ON public.ordering_sheet_requisitions;
CREATE POLICY os_reqs_select ON public.ordering_sheet_requisitions FOR SELECT USING (user_can('procurement.ordering_sheets'));

-- All writes go through the SECURITY DEFINER RPCs below (00258 precedent).
REVOKE INSERT, UPDATE, DELETE ON public.ordering_sheets, public.ordering_sheet_lines,
  public.ordering_sheet_line_qtys, public.ordering_sheet_requisitions FROM authenticated, anon;

-- Realtime, for the list screen -- guarded so this is a no-op if the
-- publication is already FOR ALL TABLES or the table's already in it.
DO $rt$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime' AND NOT puballtables)
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'ordering_sheets') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.ordering_sheets;
  END IF;
END
$rt$;

-- Derives this expense's purchased-item rows straight from its own
-- metadata->'item_receipts' (ExpenseForm.jsx's own snapshot shape, 00310/
-- 00320), one row per distinct catalog item: resolved id is
-- resulting_item_id (set once received) else matched_item_id, source is
-- matched_source; an unresolved line (no match at all -- a "new" item) keys
-- on its own (lower-cased, trimmed) name instead, and still shows up,
-- splittable, just not convertible later (store_requisition_items.item_id is
-- NOT NULL, 00073). A cancelled line (cancel_reason set) is dropped
-- entirely. Duplicate purchases of the same item merge: quantity summed,
-- rate qty-weighted. Internal only (EXECUTE revoked below) -- the public
-- rpc_derive_ordering_sheet_lines wrapper is what the client actually calls.
CREATE OR REPLACE FUNCTION public._derive_ordering_sheet_lines(p_expense_id bigint)
RETURNS TABLE(item_source text, item_id bigint, item_name text, unit text, category_name text, purchased_qty numeric, rate_paise bigint, sort_order int)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  WITH meta AS (
    SELECT e.metadata AS m FROM public.expenses e WHERE e.id = p_expense_id
  ),
  receipts AS (
    SELECT
      r.ord::int AS ord,
      NULLIF(r.item->>'matched_source', '') AS matched_source,
      NULLIF(r.item->>'resulting_item_id', '')::bigint AS resulting_item_id,
      NULLIF(r.item->>'matched_item_id', '')::bigint AS matched_item_id,
      NULLIF(r.item->>'matched_category_id', '')::bigint AS matched_category_id,
      NULLIF(r.item->>'query', '') AS query,
      NULLIF(r.item->>'unit', '') AS unit,
      COALESCE(NULLIF(r.item->>'qty_received', '')::numeric, NULLIF(r.item->>'qty', '')::numeric, 0) AS qty,
      COALESCE(NULLIF(r.item->>'rate_paise', '')::bigint, 0) AS rate_paise,
      NULLIF(r.item->>'cancel_reason', '') AS cancel_reason
    FROM meta, jsonb_array_elements(COALESCE(meta.m->'item_receipts', '[]'::jsonb)) WITH ORDINALITY AS r(item, ord)
  ),
  keyed AS (
    SELECT receipts.*,
      CASE
        WHEN COALESCE(resulting_item_id, matched_item_id) IS NOT NULL
          THEN COALESCE(matched_source, 'inventory') || ':' || COALESCE(resulting_item_id, matched_item_id)::text
        ELSE 'new:' || lower(trim(COALESCE(query, '')))
      END AS merge_key
    FROM receipts
    WHERE cancel_reason IS NULL
  ),
  grouped AS (
    SELECT
      merge_key,
      MIN(ord) AS first_ord,
      -- COALESCE'd the same way merge_key already folds a NULL matched_source
      -- to 'inventory' -- without it, a resolved item whose own
      -- matched_source happened to be NULL would store a NULL item_source
      -- while having merged under an 'inventory:<id>' key, disagreeing with
      -- its own identity everywhere else this table's rows get matched by
      -- (item_source, item_id).
      COALESCE((array_agg(matched_source ORDER BY ord) FILTER (WHERE COALESCE(resulting_item_id, matched_item_id) IS NOT NULL))[1], 'inventory') AS g_item_source,
      (array_agg(COALESCE(resulting_item_id, matched_item_id) ORDER BY ord) FILTER (WHERE COALESCE(resulting_item_id, matched_item_id) IS NOT NULL))[1] AS g_item_id,
      -- Guarded the same way g_unit/g_category_id already are below -- picking
      -- array index [1] unfiltered can land on the first duplicate receipt's
      -- own query text even when it's blank, when a later duplicate in the
      -- same group actually has a real name.
      (array_agg(query ORDER BY ord) FILTER (WHERE NULLIF(trim(COALESCE(query, '')), '') IS NOT NULL))[1] AS g_item_name,
      (array_agg(unit ORDER BY ord) FILTER (WHERE unit IS NOT NULL))[1] AS g_unit,
      (array_agg(matched_category_id ORDER BY ord) FILTER (WHERE matched_category_id IS NOT NULL))[1] AS g_category_id,
      SUM(qty) AS g_purchased_qty,
      CASE WHEN SUM(qty) > 0 THEN ROUND(SUM(qty * rate_paise) / SUM(qty)) ELSE MAX(rate_paise) END AS g_rate_paise
    FROM keyed
    GROUP BY merge_key
  )
  SELECT
    g.g_item_source,
    g.g_item_id,
    COALESCE(g.g_item_name, '(unnamed item)'),
    g.g_unit,
    cat.name,
    g.g_purchased_qty,
    g.g_rate_paise::bigint,
    (ROW_NUMBER() OVER (ORDER BY g.first_ord))::int
  FROM grouped g
  LEFT JOIN public.categories cat ON cat.id = g.g_category_id
  ORDER BY g.first_ord;
$function$;
REVOKE ALL ON FUNCTION public._derive_ordering_sheet_lines(bigint) FROM PUBLIC, authenticated, anon;

-- Public read-only preview of what a sheet's rows would derive to -- used
-- before a sheet exists yet (so the form can show rows to fill quantities
-- into before the first save) and by "Refresh from expense" (so the client
-- can diff against its currently-loaded rows and list what would be removed,
-- before actually asking the save RPC to apply that refresh).
CREATE OR REPLACE FUNCTION public.rpc_derive_ordering_sheet_lines(p_expense_id bigint)
RETURNS TABLE(item_source text, item_id bigint, item_name text, unit text, category_name text, purchased_qty numeric, rate_paise bigint, sort_order int)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT user_can('procurement.ordering_sheets') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  RETURN QUERY SELECT d.item_source, d.item_id, d.item_name, d.unit, d.category_name, d.purchased_qty, d.rate_paise, d.sort_order
    FROM public._derive_ordering_sheet_lines(p_expense_id) d;
END;
$function$;

-- Creates or updates the one Ordering Sheet an expense can have. Lines are
-- only (re)derived from the expense on the very first save (no existing
-- lines yet) or when p_refresh is explicitly true ("Refresh from expense") --
-- an ordinary save on an already-derived sheet only ever touches the header
-- and the section quantities, never the row list itself, so a quantity the
-- user already typed in can't be silently lost on save. p_qtys: jsonb array
-- of { item_source, item_id, item_name, qtys: { <section>: <qty> } },
-- matched against this sheet's own lines by (item_source, item_id,
-- item_name) -- the same identity the derive function already merges
-- duplicates on, so this is never ambiguous.
CREATE OR REPLACE FUNCTION public.rpc_save_ordering_sheet(p_expense_id bigint, p_header jsonb, p_qtys jsonb, p_refresh boolean DEFAULT false)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_sheet_id bigint;
  v_creator uuid;
  v_exp record;
  v_venue_id integer := NULLIF(p_header->>'venue_id', '')::integer;
  v_sheet_date date := NULLIF(p_header->>'sheet_date', '')::date;
  v_event_id bigint := NULLIF(p_header->>'event_id', '')::bigint;
  v_function_date date := NULLIF(p_header->>'function_date', '')::date;
  v_function_label text := NULLIF(trim(p_header->>'function_label'), '');
  v_slip_no text := NULLIF(trim(p_header->>'slip_no'), '');
  v_remarks text := NULLIF(trim(p_header->>'remarks'), '');
  v_q jsonb;
BEGIN
  IF NOT user_can('procurement.ordering_sheets') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF v_sheet_date IS NULL THEN
    RAISE EXCEPTION 'Sheet date is required';
  END IF;
  IF v_venue_id IS NULL THEN
    RAISE EXCEPTION 'Venue is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.venues WHERE id = v_venue_id AND active) THEN
    RAISE EXCEPTION 'Venue not found or inactive';
  END IF;

  SELECT e.id, e.deleted_at, e.expense_sub_type_id INTO v_exp
  FROM public.expenses e WHERE e.id = p_expense_id;
  IF v_exp.id IS NULL OR v_exp.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.expense_sub_types st WHERE st.id = v_exp.expense_sub_type_id AND st.ordering_sheet_enabled
  ) THEN
    RAISE EXCEPTION 'This expense is not eligible for an Ordering Sheet';
  END IF;

  SELECT id, created_by INTO v_sheet_id, v_creator FROM public.ordering_sheets WHERE expense_id = p_expense_id FOR UPDATE;

  IF v_sheet_id IS NOT NULL THEN
    IF v_creator IS DISTINCT FROM auth.uid() AND NOT user_can('procurement.ordering_sheets.manage') THEN
      RAISE EXCEPTION 'Not permitted';
    END IF;
    IF EXISTS (SELECT 1 FROM public.ordering_sheet_requisitions WHERE ordering_sheet_id = v_sheet_id) THEN
      RAISE EXCEPTION 'This Ordering Sheet has already been converted to a Store Requisition and is locked';
    END IF;
    UPDATE public.ordering_sheets SET
      venue_id = v_venue_id, sheet_date = v_sheet_date, event_id = v_event_id,
      function_date = v_function_date, function_label = v_function_label,
      slip_no = v_slip_no, remarks = v_remarks,
      updated_by = auth.uid(), updated_at = now()
    WHERE id = v_sheet_id;
  ELSE
    -- Two concurrent first-saves on the same brand-new expense both pass the
    -- FOR UPDATE lookup above empty-handed (there's no row yet for either to
    -- lock) and both reach this INSERT -- the loser hits expenses_id's own
    -- UNIQUE constraint. Caught here and re-raised as a plain-English message
    -- instead of a raw constraint-violation error bubbling to the client.
    BEGIN
      INSERT INTO public.ordering_sheets
        (expense_id, venue_id, sheet_date, event_id, function_date, function_label, slip_no, remarks, created_by)
      VALUES
        (p_expense_id, v_venue_id, v_sheet_date, v_event_id, v_function_date, v_function_label, v_slip_no, v_remarks, auth.uid())
      RETURNING id INTO v_sheet_id;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'An Ordering Sheet for this expense was just created by someone else -- reload and try again';
    END;
  END IF;

  IF p_refresh OR NOT EXISTS (SELECT 1 FROM public.ordering_sheet_lines WHERE ordering_sheet_id = v_sheet_id) THEN
    -- Identity for matching an existing stored line against a fresh derive
    -- row is (item_source, item_id) once resolved -- item_name is only ever
    -- a snapshot of the originally typed text and can be edited on the
    -- expense (or simply differ once an item resolves and the derive
    -- function's own g_item_name picks a different duplicate's query text)
    -- without that meaning a different catalog item. An unresolved ("new")
    -- item has no item_id yet, so name is all it has to match on.
    --
    -- An unresolved line whose name matches a just-resolved derive row is
    -- re-keyed in place (UPDATE, not delete+insert) so it keeps its id --
    -- and therefore keeps its ordering_sheet_line_qtys (ON DELETE CASCADE on
    -- line_id) -- instead of the quantities a user already typed in being
    -- silently wiped the moment the item they described gets received.
    UPDATE public.ordering_sheet_lines l SET
      item_source = d.item_source, item_id = d.item_id, item_name = d.item_name,
      unit = d.unit, category_name = d.category_name, purchased_qty = d.purchased_qty,
      rate_paise = d.rate_paise, sort_order = d.sort_order
    FROM public._derive_ordering_sheet_lines(p_expense_id) d
    WHERE l.ordering_sheet_id = v_sheet_id
      AND l.item_id IS NULL AND d.item_id IS NOT NULL
      AND lower(trim(l.item_name)) = lower(trim(d.item_name))
      AND NOT EXISTS (
        -- Never re-key into an identity this sheet already has a (different)
        -- resolved line for -- the resolved-identity unique index would
        -- reject it anyway; leave such a line alone and let the normal
        -- delete/insert pass below sort it out instead.
        SELECT 1 FROM public.ordering_sheet_lines l2
        WHERE l2.ordering_sheet_id = v_sheet_id AND l2.id <> l.id
          AND l2.item_id IS NOT DISTINCT FROM d.item_id
          AND l2.item_source IS NOT DISTINCT FROM d.item_source
      );

    -- Lines no longer present in a fresh derive are dropped (cascades their
    -- quantities) -- the client already showed the user what this would
    -- remove before ever calling save with p_refresh.
    DELETE FROM public.ordering_sheet_lines l
    WHERE l.ordering_sheet_id = v_sheet_id
      AND NOT EXISTS (
        SELECT 1 FROM public._derive_ordering_sheet_lines(p_expense_id) d
        WHERE (l.item_id IS NOT NULL AND d.item_id IS NOT NULL
               AND d.item_id = l.item_id AND d.item_source = l.item_source)
           OR (l.item_id IS NULL AND d.item_id IS NULL AND lower(trim(d.item_name)) = lower(trim(l.item_name)))
      );

    -- A line still present keeps its id (and so keeps its quantities) --
    -- only its snapshot columns refresh to the expense's current numbers.
    UPDATE public.ordering_sheet_lines l SET
      item_name = d.item_name, unit = d.unit, category_name = d.category_name,
      purchased_qty = d.purchased_qty, rate_paise = d.rate_paise, sort_order = d.sort_order
    FROM public._derive_ordering_sheet_lines(p_expense_id) d
    WHERE l.ordering_sheet_id = v_sheet_id
      AND ((l.item_id IS NOT NULL AND d.item_id IS NOT NULL
            AND d.item_id = l.item_id AND d.item_source = l.item_source)
        OR (l.item_id IS NULL AND d.item_id IS NULL AND lower(trim(d.item_name)) = lower(trim(l.item_name))));

    INSERT INTO public.ordering_sheet_lines (ordering_sheet_id, item_source, item_id, item_name, unit, category_name, purchased_qty, rate_paise, sort_order)
    SELECT v_sheet_id, d.item_source, d.item_id, d.item_name, d.unit, d.category_name, d.purchased_qty, d.rate_paise, d.sort_order
    FROM public._derive_ordering_sheet_lines(p_expense_id) d
    WHERE NOT EXISTS (
      SELECT 1 FROM public.ordering_sheet_lines l
      WHERE l.ordering_sheet_id = v_sheet_id
        AND ((l.item_id IS NOT NULL AND d.item_id IS NOT NULL
              AND d.item_id = l.item_id AND d.item_source = l.item_source)
          OR (l.item_id IS NULL AND d.item_id IS NULL AND lower(trim(d.item_name)) = lower(trim(l.item_name))))
    );
  END IF;

  -- p_qtys identity mirrors the line-matching scheme directly above: a
  -- resolved item by (item_source, item_id), an unresolved one by name. But
  -- the CLIENT may still be sending a qty keyed on an item's PRE-refresh
  -- identity -- its own `lines` state may not have replayed the refresh
  -- locally yet (p_refresh's own re-key UPDATE just moved this exact line
  -- from item_id IS NULL to a real resolved id, in the very same
  -- transaction) -- so when v_q_item_id is NULL, match by name against ANY
  -- line (resolved or not), not only an still-unresolved one; otherwise the
  -- now-re-keyed row no longer matches its own incoming qty at all and the
  -- quantity is silently dropped via the CONTINUE below.
  FOR v_q IN SELECT * FROM jsonb_array_elements(COALESCE(p_qtys, '[]'::jsonb)) LOOP
    DECLARE
      v_line_id bigint;
      v_sections jsonb := v_q->'qtys';
      v_sec text;
      v_qty numeric;
      v_q_item_id bigint := NULLIF(v_q->>'item_id', '')::bigint;
      v_q_item_source text := NULLIF(v_q->>'item_source', '');
      v_q_item_name text := v_q->>'item_name';
    BEGIN
      SELECT l.id INTO v_line_id FROM public.ordering_sheet_lines l
      WHERE l.ordering_sheet_id = v_sheet_id
        AND ((v_q_item_id IS NOT NULL AND l.item_id = v_q_item_id AND l.item_source = v_q_item_source)
          OR (v_q_item_id IS NULL AND lower(trim(l.item_name)) = lower(trim(v_q_item_name))))
      -- Prefers an already-resolved row over a still-unresolved one when a
      -- name match happens to hit both (rare) -- the resolved row is the
      -- authoritative, current identity once a refresh has re-keyed it.
      ORDER BY (l.item_id IS NULL) ASC
      LIMIT 1;
      IF v_line_id IS NULL THEN
        CONTINUE;  -- a quantity for a line a refresh just dropped -- ignore
      END IF;

      DELETE FROM public.ordering_sheet_line_qtys WHERE line_id = v_line_id;
      FOR v_sec IN SELECT jsonb_object_keys(COALESCE(v_sections, '{}'::jsonb)) LOOP
        v_qty := NULLIF(v_sections->>v_sec, '')::numeric;
        IF v_qty IS NOT NULL AND v_qty > 0 THEN
          INSERT INTO public.ordering_sheet_line_qtys (line_id, section, qty) VALUES (v_line_id, v_sec, v_qty);
        END IF;
      END LOOP;
    END;
  END LOOP;

  RETURN v_sheet_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_delete_ordering_sheet(p_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_creator uuid;
BEGIN
  IF NOT user_can('procurement.ordering_sheets') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  SELECT created_by INTO v_creator FROM public.ordering_sheets WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ordering Sheet not found';
  END IF;
  IF v_creator IS DISTINCT FROM auth.uid() AND NOT user_can('procurement.ordering_sheets.manage') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ordering_sheet_requisitions WHERE ordering_sheet_id = p_id) THEN
    RAISE EXCEPTION 'This Ordering Sheet has been converted to a Store Requisition and cannot be deleted';
  END IF;
  DELETE FROM public.ordering_sheets WHERE id = p_id;
END;
$function$;

-- Glue call from StoreRequisitionForm.jsx once a requisition converted from
-- an Ordering Sheet actually saves -- idempotent (a retried submit after a
-- flaky network just links the same pair again, a harmless no-op). Gated on
-- procurement.requisitions (what rpc_submit_store_requisition itself
-- checks, same as StoreTransferDetail.jsx's own convert gate), not
-- procurement.ordering_sheets -- this call is about locking a Store
-- Requisition, not about Ordering Sheets permission. Also requires the
-- caller to actually be that requisition's own creator, so a sheet holder
-- can't lock an arbitrary Store Requisition (one they didn't create) against
-- a sheet just by guessing its id.
CREATE OR REPLACE FUNCTION public.rpc_link_ordering_sheet_requisition(p_sheet_id bigint, p_store_requisition_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_req_creator uuid;
BEGIN
  IF NOT user_can('procurement.requisitions') THEN
    RAISE EXCEPTION 'Not permitted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.ordering_sheets WHERE id = p_sheet_id) THEN
    RAISE EXCEPTION 'Ordering Sheet not found';
  END IF;
  SELECT created_by INTO v_req_creator FROM public.store_requisitions WHERE id = p_store_requisition_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Store Requisition not found';
  END IF;
  IF v_req_creator IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Not permitted -- not the creator of this Store Requisition';
  END IF;
  INSERT INTO public.ordering_sheet_requisitions (ordering_sheet_id, store_requisition_id, created_by)
  VALUES (p_sheet_id, p_store_requisition_id, auth.uid())
  ON CONFLICT (ordering_sheet_id, store_requisition_id) DO NOTHING;
END;
$function$;

-- fn_merge_events, re-created verbatim from 00323 plus one added line:
-- an Ordering Sheet can be linked to a tentative event the same way an
-- expense can, and needs to follow it onto its real LMS target on merge,
-- same reasoning as every other event_id column this function already
-- carries over.
CREATE OR REPLACE FUNCTION public.fn_merge_events(p_tentative_id bigint, p_target_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_source events%rowtype;
  v_target events%rowtype;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_tentative_id = p_target_id THEN
    RAISE EXCEPTION 'cannot merge an event into itself';
  END IF;

  SELECT * INTO v_source FROM events WHERE id = p_tentative_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'source event not found'; END IF;
  IF NOT v_source.is_tentative THEN RAISE EXCEPTION 'source event is not a tentative event'; END IF;
  IF v_source.merged_into_id IS NOT NULL THEN RAISE EXCEPTION 'source event has already been merged'; END IF;

  SELECT * INTO v_target FROM events WHERE id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'target event not found'; END IF;
  IF v_target.merged_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'target event has itself been merged elsewhere — pick its merge target instead';
  END IF;

  UPDATE event_items SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE event_manpower SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE challans SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE event_ledger SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE extra_plate_issues SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE extra_plate_collections SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE expenses SET event_id = p_target_id::integer WHERE event_id = p_tentative_id::integer;
  UPDATE expense_allocations SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE requisitions SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE projects SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE cost_transfers SET from_event_id = p_target_id WHERE from_event_id = p_tentative_id;
  UPDATE cost_transfers SET to_event_id = p_target_id WHERE to_event_id = p_tentative_id;
  UPDATE production_orders SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE wallet_transactions SET reference_id = p_target_id::text
    WHERE reference_type = 'collection' AND reference_id = p_tentative_id::text;
  UPDATE store_requisitions SET event_ids = array_replace(event_ids, p_tentative_id, p_target_id)
    WHERE p_tentative_id = ANY(event_ids);
  UPDATE event_addons SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE ordering_sheets SET event_id = p_target_id WHERE event_id = p_tentative_id;

  UPDATE events SET merged_into_id = p_target_id WHERE id = p_tentative_id;

  -- The merge just moved real money (add-ons, expenses, collections, ...)
  -- onto the target -- whatever was already entered in Tally against its
  -- old total is now stale.
  UPDATE events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = p_target_id AND tally_entered_by IS NOT NULL;
END;
$$;

NOTIFY pgrst, 'reload schema';
