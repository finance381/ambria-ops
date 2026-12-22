-- Security review follow-up, item #3: the 7 views anon could read with zero
-- login, bypassing RLS entirely on their underlying tables (views run with
-- their owner's rights by default -- RLS on the base table only applies when
-- the view itself opts in with security_invoker, which none of these do).
--
-- Deliberately the narrowest fix that closes the actual flagged hole: revoke
-- anon's access outright, leave authenticated's SELECT and the view
-- definitions themselves completely untouched. A few of these (the expense
-- and vendor ledgers in particular) read as intentional "any signed-in
-- finance/ops user sees every row, not just their own" reporting surfaces --
-- turning on security_invoker would make them start enforcing the
-- underlying tables' own row-level RLS for the calling user instead, which
-- is a real behavior change for a currently-working feature, not a pure
-- security tightening. That's a product call, not something to guess at
-- here -- if any of these 7 should also be scoped per logged-in user, flag
-- it and we'll look at that view's own policies specifically.
--
-- Confirmed live: every one of these 7 is only ever `.select(...)`-ed from
-- src/ (grepped for `.insert(`/`.update(`/`.delete(` against each view name,
-- zero hits) -- authenticated never needs anything but SELECT on a view.
DO $$
DECLARE
  v text;
  open_views text[] := ARRAY[
    'events_safe', 'v_ledger', 'v_vendor_ledger', 'v_item_purchase_history',
    'v_review_queue', 'v_vendor_tags', 'v_wallet_lock_status'
  ];
BEGIN
  FOREACH v IN ARRAY open_views LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', v);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE public.%I FROM authenticated', v);
  END LOOP;
END $$;
