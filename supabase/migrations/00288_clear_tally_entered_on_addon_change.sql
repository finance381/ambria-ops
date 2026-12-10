-- A Function Add-on changes what's actually owed on a contract, same as an
-- LMS-side field change (see sync-events/index.ts's new clearIds logic) --
-- so adding/editing/removing one invalidates whatever was already entered in
-- Tally against the old total. Clears events.tally_entered_by/_at on the
-- parent event (only meaningful when it was set; the UPDATE is a no-op
-- otherwise) from inside all three existing Function Add-on RPCs, same
-- permission/validation as each already had -- only the trailing clear is
-- new.

CREATE OR REPLACE FUNCTION public.fn_add_event_addon(
  p_event_id bigint, p_name text, p_qty numeric, p_rate_paise bigint,
  p_amount_paise bigint, p_description text DEFAULT NULL::text
)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_id bigint;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('events.list.addon') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'fn_add_event_addon: name is required';
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'fn_add_event_addon: qty must be positive';
  END IF;
  IF p_rate_paise IS NULL THEN
    RAISE EXCEPTION 'fn_add_event_addon: rate is required';
  END IF;
  IF p_amount_paise IS NULL THEN
    RAISE EXCEPTION 'fn_add_event_addon: amount is required';
  END IF;
  IF p_description IS NULL OR btrim(p_description) = '' THEN
    RAISE EXCEPTION 'fn_add_event_addon: description is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.events WHERE id = p_event_id) THEN
    RAISE EXCEPTION 'fn_add_event_addon: event % not found', p_event_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.events WHERE id = p_event_id AND merged_into_id IS NOT NULL) THEN
    RAISE EXCEPTION 'fn_add_event_addon: this function has been merged into another -- add the add-on there instead';
  END IF;

  INSERT INTO public.event_addons (event_id, name, qty, rate_paise, amount_paise, description, created_by)
  VALUES (p_event_id, btrim(p_name), p_qty, p_rate_paise, p_amount_paise, btrim(p_description), auth.uid())
  RETURNING id INTO v_id;

  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = p_event_id AND tally_entered_by IS NOT NULL;

  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_update_event_addon(
  p_addon_id bigint, p_name text, p_qty numeric, p_rate_paise bigint,
  p_amount_paise bigint, p_description text DEFAULT NULL::text
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_event_id bigint;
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
  WHERE id = p_addon_id AND deleted_at IS NULL
  RETURNING event_id INTO v_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fn_update_event_addon: add-on % not found', p_addon_id;
  END IF;

  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = v_event_id AND tally_entered_by IS NOT NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_delete_event_addon(p_addon_id bigint, p_reason text DEFAULT NULL::text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_event_id bigint;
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
  WHERE id = p_addon_id AND deleted_at IS NULL
  RETURNING event_id INTO v_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fn_delete_event_addon: add-on % not found', p_addon_id;
  END IF;

  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = v_event_id AND tally_entered_by IS NOT NULL;
END;
$function$;

NOTIFY pgrst, 'reload schema';
