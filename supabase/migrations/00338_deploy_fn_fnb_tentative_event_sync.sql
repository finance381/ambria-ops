-- Deploys the part of migration 00188 that never actually landed live (its
-- own CREATE OR REPLACE FUNCTION fn_fnb_tentative_event_sync was confirmed
-- missing via a live pg_proc lookup during the F3 security review -- 00188
-- itself was apparently never applied). Without this, the fnb-event-sync
-- edge function (the "tentative event" path for Fnbapp bookings with no LMS
-- contract behind them) fails every call with "function ... does not exist".
--
-- This is NOT a straight re-run of 00188: that migration's third piece, a
-- CREATE OR REPLACE FUNCTION fn_merge_events, has since been superseded by 8
-- later migrations (00201, 00228, 00232, 00233, 00289, 00292, 00323, 00324)
-- -- confirmed live, byte-for-byte, to already be at the 00324 version.
-- Re-running 00188's 137-migrations-stale copy would silently regress
-- fn_merge_events, dropping its expense_allocations/event_addons/
-- ordering_sheets handling and its tally_entered_by/at reset on merge. The
-- one thing 00188's version of fn_merge_events added (repointing
-- store_requisitions.event_ids on merge) is already present in the live
-- 00324 version, so nothing is lost by leaving fn_merge_events untouched
-- here. Only the genuinely missing pieces follow: the column/index
-- fn_fnb_tentative_event_sync needs, and the function itself.

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS fnb_external_ref text;

CREATE UNIQUE INDEX IF NOT EXISTS events_fnb_external_ref_uniq
  ON public.events(fnb_external_ref) WHERE fnb_external_ref IS NOT NULL;

-- p_payload: { external_ref, client_name, venue_name, function_date, pax?, function_type }
-- venue_name is resolved against the venues master by exact name match
-- (case/whitespace-insensitive) -- Fnbapp has no visibility into Ops' venue
-- ids, so it sends plain text, same "Other" fallback
-- fn_create_tentative_event's own UI already offers a human for a venue
-- that's not one of the 4 main properties.
--
-- No user_can() gate -- same trust model fn_fnb_store_requisition_sync
-- already uses for this integration: the edge function's shared-secret auth
-- is the real gate, there is no calling Ops user. (Its own EXECUTE grants
-- were already locked down to service_role-only in migration 00333, so this
-- is additionally safe against direct anon/authenticated RPC calls.)
CREATE OR REPLACE FUNCTION public.fn_fnb_tentative_event_sync(p_payload jsonb)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_external_ref  text := p_payload->>'external_ref';
  v_client_name   text := trim(coalesce(p_payload->>'client_name', ''));
  v_venue_name_in text := trim(coalesce(p_payload->>'venue_name', ''));
  v_function_date date := (p_payload->>'function_date')::date;
  v_pax           integer := nullif(p_payload->>'pax', '')::integer;
  v_function_type text := trim(coalesce(p_payload->>'function_type', ''));
  v_existing      events%rowtype;
  v_venue_id      integer;
  v_venue_name    text;
  v_id            bigint;
BEGIN
  IF v_external_ref IS NULL OR trim(v_external_ref) = '' THEN
    RAISE EXCEPTION 'external_ref required' USING ERRCODE = 'P0001';
  END IF;
  IF v_client_name = '' THEN
    RAISE EXCEPTION 'client_name required' USING ERRCODE = 'P0001';
  END IF;
  IF v_function_date IS NULL THEN
    RAISE EXCEPTION 'function_date required' USING ERRCODE = 'P0001';
  END IF;
  IF v_function_type = '' THEN
    RAISE EXCEPTION 'function_type required' USING ERRCODE = 'P0001';
  END IF;
  IF v_venue_name_in = '' THEN
    RAISE EXCEPTION 'venue_name required' USING ERRCODE = 'P0001';
  END IF;

  SELECT id, name INTO v_venue_id, v_venue_name
  FROM public.venues WHERE lower(trim(name)) = lower(v_venue_name_in) LIMIT 1;
  IF v_venue_id IS NULL THEN
    v_venue_name := v_venue_name_in; -- no match -- stored as free text, same as "Other" venue
  END IF;

  SELECT * INTO v_existing FROM public.events WHERE fnb_external_ref = v_external_ref;

  IF FOUND THEN
    IF v_existing.merged_into_id IS NOT NULL THEN
      -- Already reconciled into a real LMS event -- that event's fields are
      -- LMS's to own from here on, not this sync's. Just report where it
      -- landed (fn_merge_events guarantees this is never itself merged
      -- again, so one hop is always the end of the chain).
      RETURN v_existing.merged_into_id;
    END IF;
    IF v_existing.is_tentative THEN
      UPDATE public.events SET
        client_name   = v_client_name,
        venue_id      = v_venue_id,
        venue_name    = v_venue_name,
        function_date = v_function_date,
        pax           = v_pax,
        function_type = v_function_type,
        event_name    = v_function_type
      WHERE id = v_existing.id;
    END IF;
    RETURN v_existing.id;
  END IF;

  INSERT INTO public.events (
    event_name, client_name, venue_id, venue_name, function_date, pax, function_type,
    is_tentative, tentative_created_at, fnb_external_ref
  ) VALUES (
    v_function_type, v_client_name, v_venue_id, v_venue_name, v_function_date, v_pax, v_function_type,
    true, now(), v_external_ref
  ) RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

-- Postgres grants EXECUTE to PUBLIC by default on a newly created function
-- (this one didn't exist before now, so migration 00333's defensive REVOKE
-- was a no-op at the time). Re-apply it now that the function actually
-- exists, so this isn't reachable by a direct anon/authenticated RPC call --
-- only the fnb-event-sync edge function's service_role client is a
-- legitimate caller.
REVOKE EXECUTE ON FUNCTION public.fn_fnb_tentative_event_sync(jsonb) FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
