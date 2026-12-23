-- Security review follow-up (F3): fn_fnb_store_requisition_sync and
-- fn_fnb_tentative_event_sync are the RPCs behind the fnb-store-requisition-
-- sync and fnb-event-sync edge functions. Both edge functions gate on a
-- shared secret (FNB_TO_OPS_REQ_SECRET) before calling their RPC with a
-- service_role client -- but that secret only gates the edge function's own
-- HTTP endpoint. Neither RPC ever had its own EXECUTE grants narrowed, so
-- both were (and, by default, any newly created SECURITY DEFINER function
-- still is) directly callable by anyone holding the public anon key via
-- PostgREST's /rest/v1/rpc/<fn> endpoint, completely bypassing the edge
-- function and its secret check. Since both RPCs perform real writes --
-- creating store requisitions, decrementing real inventory, upserting
-- tentative events -- this amounted to an open write endpoint gated by
-- nothing.
--
-- Neither RPC is called from src/ (grepped -- zero `supabase.rpc('fn_fnb_*')`
-- client call sites) or from any trigger/other function (grepped
-- supabase/migrations -- only ever CREATE OR REPLACE'd, never invoked
-- elsewhere). Their only legitimate callers are the two edge functions
-- above, which always use a service_role client -- so EXECUTE is revoked
-- from anon and authenticated entirely, leaving the real gate (the edge
-- function's shared-secret check) as the only way in, same as before, minus
-- the bypass.
REVOKE EXECUTE ON FUNCTION public.fn_fnb_store_requisition_sync(jsonb) FROM PUBLIC, anon, authenticated;

-- fn_fnb_tentative_event_sync (migration 00188) does not exist on the live
-- database -- confirmed via pg_proc, not just assumed -- so its own tracked
-- migration was apparently never applied. Revoking it here defensively
-- (rather than failing the whole batch, as a plain REVOKE did the first
-- time this was run) so this migration stays correct either way: a no-op
-- today, and still the right grant the moment 00188 (or its equivalent) is
-- ever actually applied.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'fn_fnb_tentative_event_sync'
      AND pg_get_function_identity_arguments(p.oid) = 'p_payload jsonb'
  ) THEN
    REVOKE EXECUTE ON FUNCTION public.fn_fnb_tentative_event_sync(jsonb) FROM PUBLIC, anon, authenticated;
  END IF;
END $$;
