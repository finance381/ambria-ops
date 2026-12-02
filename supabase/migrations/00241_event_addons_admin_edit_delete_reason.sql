-- Two tightenings on Function Add-ons, both the user's own call:
-- 1) Editing an existing add-on's details is admin-only now (adding a new
--    one, and deleting one, stay open to whoever already holds
--    events.list.addon -- only *editing* tightens).
-- 2) Deleting one now requires a reason, recorded alongside the existing
--    deleted_at/deleted_by audit trail.
ALTER TABLE public.event_addons ADD COLUMN IF NOT EXISTS deleted_reason text;

CREATE OR REPLACE FUNCTION public.fn_update_event_addon(
  p_addon_id bigint, p_name text, p_qty numeric, p_rate_paise bigint,
  p_amount_paise bigint, p_description text DEFAULT NULL::text
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('events.list.addon') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF public.user_role() <> 'admin' THEN
    RAISE EXCEPTION 'only an admin can edit a Function Add-on' USING errcode = '42501';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'fn_update_event_addon: name is required';
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'fn_update_event_addon: qty must be positive';
  END IF;
  IF p_rate_paise IS NULL THEN
    RAISE EXCEPTION 'fn_update_event_addon: rate is required';
  END IF;
  IF p_amount_paise IS NULL THEN
    RAISE EXCEPTION 'fn_update_event_addon: amount is required';
  END IF;
  IF p_description IS NULL OR btrim(p_description) = '' THEN
    RAISE EXCEPTION 'fn_update_event_addon: description is required';
  END IF;

  UPDATE public.event_addons
  SET name = btrim(p_name), qty = p_qty, rate_paise = p_rate_paise, amount_paise = p_amount_paise,
      description = btrim(p_description),
      updated_by = auth.uid(), updated_at = now()
  WHERE id = p_addon_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fn_update_event_addon: add-on % not found', p_addon_id;
  END IF;
END;
$function$;

-- Replaces the single-arg signature from 00232 entirely -- dropped, not
-- just shadowed, so there's no reason-less path left callable.
DROP FUNCTION IF EXISTS public.fn_delete_event_addon(bigint);

CREATE OR REPLACE FUNCTION public.fn_delete_event_addon(p_addon_id bigint, p_reason text DEFAULT NULL::text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('events.list.addon') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'fn_delete_event_addon: a reason is required';
  END IF;

  UPDATE public.event_addons
  SET deleted_at = now(), deleted_by = auth.uid(), deleted_reason = btrim(p_reason)
  WHERE id = p_addon_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fn_delete_event_addon: add-on % not found', p_addon_id;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_delete_event_addon(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_delete_event_addon(bigint, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
