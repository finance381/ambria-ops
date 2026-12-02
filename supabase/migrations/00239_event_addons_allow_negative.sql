-- Allow a Function Add-on to carry a negative rate/amount so it can record a
-- discount or adjustment (e.g. "Nishu Adjustment -1,00,000") against a
-- contract's Total Deal, not just an extra charge. Qty stays positive --
-- the sign always lives in rate/amount, same convention as every other
-- money figure in this app.
ALTER TABLE public.event_addons DROP CONSTRAINT IF EXISTS event_addons_rate_paise_check;
ALTER TABLE public.event_addons DROP CONSTRAINT IF EXISTS event_addons_amount_paise_check;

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
  IF NOT EXISTS (SELECT 1 FROM public.events WHERE id = p_event_id) THEN
    RAISE EXCEPTION 'fn_add_event_addon: event % not found', p_event_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.events WHERE id = p_event_id AND merged_into_id IS NOT NULL) THEN
    RAISE EXCEPTION 'fn_add_event_addon: this function has been merged into another -- add the add-on there instead';
  END IF;

  INSERT INTO public.event_addons (event_id, name, qty, rate_paise, amount_paise, description, created_by)
  VALUES (p_event_id, btrim(p_name), p_qty, p_rate_paise, p_amount_paise, NULLIF(btrim(COALESCE(p_description, '')), ''), auth.uid())
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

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

  UPDATE public.event_addons
  SET name = btrim(p_name), qty = p_qty, rate_paise = p_rate_paise, amount_paise = p_amount_paise,
      description = NULLIF(btrim(COALESCE(p_description, '')), ''),
      updated_by = auth.uid(), updated_at = now()
  WHERE id = p_addon_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fn_update_event_addon: add-on % not found', p_addon_id;
  END IF;
END;
$function$;

NOTIFY pgrst, 'reload schema';
