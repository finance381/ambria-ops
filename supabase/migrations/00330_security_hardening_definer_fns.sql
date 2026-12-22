-- Security review follow-up, item #4: 10 more SECURITY DEFINER functions
-- that run with the function owner's privileges and do zero caller-identity
-- or permission check internally, callable by anon with zero login because
-- Postgres/Supabase grants EXECUTE on every new function to anon,
-- authenticated and service_role by default unless something explicitly
-- revokes it -- none of these ever did.
--
-- Two different fixes, depending on how each function is actually reached:
--
-- Group A -- real client-facing reporting/editing RPCs (confirmed via
-- `supabase.rpc('<name>', ...)` call sites across src/, all from modules
-- that only render behind the logged-in app shell): strip just anon's
-- EXECUTE, the same narrow fix already applied to the open tables/views in
-- 00328/00329. authenticated keeps calling these exactly as today.
--   - fn_profile_names(uuid[])           -- name/signature lookup, ~25 call sites
--   - fn_event_group_balance(bigint[])   -- event cash/bank balance summary
--   - fn_event_collections(bigint[])     -- event collection/ledger rows
--   - fn_dvc_update_header(bigint,jsonb) -- decor var-cost sheet header save
--   - fn_dvc_delete_entry(bigint)        -- decor var-cost entry delete
--
-- Group B -- grepped zero hits anywhere in src/ or supabase/functions/,
-- reachable only from inside triggers or other SECURITY DEFINER functions
-- (which run as the function owner and so never need a caller grant at
-- all, regardless of what's revoked here): drop EXECUTE entirely, for both
-- anon and authenticated. fn_auto_receive_expense's own 00287 comment
-- already documents this as the original intent ("intentionally NOT
-- granted to authenticated ... reachable only via the triggers") -- live
-- grants had simply drifted from that via Supabase's default-grant
-- behavior, the same live-vs-tracked drift seen elsewhere in this review.
--   - fn_auto_receive_expense(bigint)
--   - fn_notify(uuid,text,text,text,text)
--   - fn_rebuild_expense_event_ledger(bigint)
--   - fn_wa_cron_tick()                  -- meant for pg_cron only
--   - log_breakage(bigint,bigint,integer,text,uuid)
REVOKE EXECUTE ON FUNCTION public.fn_profile_names(uuid[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_event_group_balance(bigint[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_event_collections(bigint[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_dvc_update_header(bigint, jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_dvc_delete_entry(bigint) FROM PUBLIC, anon;

REVOKE EXECUTE ON FUNCTION public.fn_auto_receive_expense(bigint) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fn_notify(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fn_rebuild_expense_event_ledger(bigint) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fn_wa_cron_tick() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.log_breakage(bigint, bigint, integer, text, uuid) FROM PUBLIC, anon, authenticated;
