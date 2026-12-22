-- Security review follow-up, first two items (of a larger list): the one
-- confirmed zero-login data-rewrite bug, and the tables anon/authenticated
-- can currently read, write, or TRUNCATE outright with no login at all.
-- Deliberately narrow -- every other finding from the same review (the open
-- views, the other zero-check SECURITY DEFINER functions, the public
-- storage buckets) is untouched here, left for its own follow-up.

-- 1. fn_replace_expense_allocations's own auth check was dead code for a
--    truly anonymous (no-login) caller. v_owner is never NULL (checked just
--    above), but auth.uid() IS null with no session -- and in SQL,
--    anything != NULL is NULL, not TRUE, so plpgsql's IF treats the whole
--    condition as false and never raises. A caller with zero login could
--    call this RPC with any expense_id and attacker-controlled allocation
--    rows. IS DISTINCT FROM treats NULL as a real, comparable value (never
--    itself NULL), closing that gap -- and is a no-op for every legitimate
--    caller: v_owner = auth.uid() still passes (false, same as before),
--    a different real owner without the approve permission still blocks
--    (true AND true, same as before).
CREATE OR REPLACE FUNCTION public.fn_replace_expense_allocations(p_expense_id bigint, p_rows jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner uuid;
  v_row jsonb;
BEGIN
  SELECT user_id INTO v_owner FROM public.expenses WHERE id = p_expense_id;
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_owner IS DISTINCT FROM auth.uid() AND NOT public.user_can('finance.expenses.approve') THEN
    RAISE EXCEPTION 'Not permitted to edit this expense' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.expense_allocations WHERE expense_id = p_expense_id;

  FOR v_row IN SELECT * FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb))
  LOOP
    INSERT INTO public.expense_allocations (expense_id, department, department_id, venue_id, expense_type_id, expense_sub_type_id, amount_paise, remarks, source, event_id)
    VALUES (
      p_expense_id,
      v_row->>'department',
      NULLIF(v_row->>'department_id', '')::bigint,
      NULLIF(v_row->>'venue_id', '')::bigint,
      NULLIF(v_row->>'expense_type_id', '')::bigint,
      NULLIF(v_row->>'expense_sub_type_id', '')::bigint,
      COALESCE((v_row->>'amount_paise')::bigint, 0),
      v_row->>'remarks',
      COALESCE(v_row->>'source', 'allocation'),
      NULLIF(v_row->>'event_id', '')::bigint
    );
  END LOOP;
END;
$function$;

-- 2. Three groups of tables, verified live (not just against the tracked
--    migrations, which are known to be behind the live schema -- quote_config
--    and quotes itself aren't in any tracked migration at all):
--
--    a) The 15 rate-card tables (00144) had RLS off entirely, with full
--       default grants -- anon and authenticated could both read, write, or
--       TRUNCATE every one of them with no login. Every read/write is from
--       RateCardEditor.jsx/QuoteCalculator.jsx, plus one more SELECT
--       (quote_event_types, for its label/icon) from ExpenseForm.jsx/
--       WalletManager.jsx -- all four only ever mount inside Shell.jsx/
--       AdminShell.jsx, which require `profile` -- so anon has no
--       legitimate use for any of them. Fix: anon loses every privilege;
--       authenticated keeps
--       exactly what it already does today (select/insert/update/delete --
--       every write in rateCardData.js is a direct table call, not an RPC,
--       so this can't be tightened to a permission check without first
--       confirming it matches every caller, which is out of scope for a
--       "don't break anything" pass) and loses only TRUNCATE/TRIGGER/
--       REFERENCES, which no app code ever uses. RLS turns on with one
--       USING (true)/WITH CHECK (true) policy for authenticated, so this is
--       a pure anon-only lockdown, zero change for a logged-in user.
DO $$
DECLARE
  t text;
  rate_card_tables text[] := ARRAY[
    'quote_date_categories', 'quote_decor_rate_cards', 'quote_decor_rate_cells',
    'quote_dj_options', 'quote_dj_rate_cells', 'quote_event_types',
    'quote_inquiry_modes', 'quote_menu_item_also_available', 'quote_menu_items',
    'quote_menu_settings', 'quote_rental_rate_cells', 'quote_season_dates',
    'quote_slots', 'quote_ttd_discounts', 'quote_venues'
  ];
BEGIN
  FOREACH t IN ARRAY rate_card_tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
    EXECUTE format('REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLE public.%I FROM authenticated', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_authenticated_all', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (true) WITH CHECK (true)', t || '_authenticated_all', t);
  END LOOP;
END $$;

--    b) quotes and quote_config already have RLS on with real, working
--       per-row policies (quotes gates by created_by/auth.uid() and admin
--       roles; quote_config by user_role()/user_can('events.ratecard')) --
--       confirmed live via pg_policies, left completely untouched here.
--       The only live gap on these two is the grant list still carrying
--       TRUNCATE (which RLS policies never govern at all -- it's an
--       all-or-nothing table privilege) plus TRIGGER/REFERENCES that no
--       app code uses. anon loses every privilege outright (its existing
--       select/insert/update/delete grants were already dead weight: the
--       policies above already return/accept nothing for a session with no
--       auth.uid()), authenticated only loses the three it never needs.
REVOKE ALL ON TABLE public.quotes, public.quote_config FROM anon;
REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLE public.quotes, public.quote_config FROM authenticated;

--    c) Eight tables with no live purpose at all -- five numbered *_bak_00305
--       safety snapshots, two more ad hoc backups, and cost_transfer_edits
--       (a real, still-used audit trail, but written only from inside
--       SECURITY DEFINER functions, which run as the function's own owner
--       and bypass table grants entirely -- so revoking the direct grants
--       here cannot break those inserts). Confirmed none of the eight are
--       referenced anywhere in src/ or in any tracked migration's own
--       queries (only ever INSERTed from inside a function body). Full
--       lockdown, no exceptions, RLS on with no policy for anyone.
DO $$
DECLARE
  t text;
  dead_tables text[] := ARRAY[
    '_v87_amount_gross_migrated', 'categories_dim_backup_20260709', 'cost_transfer_edits',
    'cs_venue_allocations_bak_00305', 'purchase_order_items_bak_00305',
    'store_requisition_items_bak_00305', 'store_requisitions_bak_00305',
    'venue_allocations_bak_00305'
  ];
BEGIN
  FOREACH t IN ARRAY dead_tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
