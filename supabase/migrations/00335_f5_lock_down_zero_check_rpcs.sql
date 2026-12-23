-- Security review follow-up (F5): close the remaining SECURITY DEFINER
-- functions that carry no internal permission/ownership check of their own
-- and are still directly callable via PostgREST's /rest/v1/rpc/<fn>
-- endpoint using the anon (and in one case authenticated) key.
--
-- calculate_quote_v2 is the one genuinely client-facing function here: it's
-- called from QuoteCalculator.jsx, which only renders inside the logged-in
-- Shell (src/App.jsx only mounts Shell after a profile loads), so no
-- anon-key caller should ever need it. authenticated keeps EXECUTE --
-- any signed-in staff member may price a quote, no finer-grained permission
-- gate is needed for a read-only pricing calculation.
REVOKE EXECUTE ON FUNCTION public.calculate_quote_v2(text, integer, integer, integer, integer, integer, integer, integer, boolean, integer) FROM PUBLIC, anon;

-- calculate_quote (v1) has no client caller left anywhere in src/ -- it was
-- superseded by calculate_quote_v2 (migration 00146) -- so EXECUTE is
-- revoked from anon and authenticated entirely rather than just anon.
REVOKE EXECUTE ON FUNCTION public.calculate_quote(text, integer, integer, integer, integer, integer, integer, integer, boolean, integer) FROM PUBLIC, anon, authenticated;

-- available_qty (singular) has no client caller and no internal caller
-- anywhere in supabase/migrations/ -- it was superseded by
-- available_qty_batch (migration 00321, which also dropped SECURITY
-- DEFINER entirely so it runs with the caller's own RLS). Fully unused, so
-- EXECUTE is revoked entirely.
REVOKE EXECUTE ON FUNCTION public.available_qty(integer, date, date, integer) FROM PUBLIC, anon, authenticated;

-- fn_dvc_apply_header has no client caller -- it's an internal helper
-- PERFORM'd only by fn_dvc_update_header and fn_dvc_save_entry, both of
-- which already gate on auth.uid()/user_can('finance.decor_var_cost')
-- before calling it (directly, or via fn_dvc_lock_draft). Revoking EXECUTE
-- here doesn't affect those callers -- a SECURITY DEFINER function's own
-- calls to another function aren't blocked by that function's grants.
REVOKE EXECUTE ON FUNCTION public.fn_dvc_apply_header(bigint, jsonb) FROM PUBLIC, anon, authenticated;

-- fn_wa_process_due_quicksends is PERFORM'd only by fn_wa_cron_tick, which
-- migration 00330 already locked down as "meant for pg_cron only". This is
-- the same function family and the same story: no client caller, meant to
-- run only as part of the cron tick.
REVOKE EXECUTE ON FUNCTION public.fn_wa_process_due_quicksends() FROM PUBLIC, anon, authenticated;
