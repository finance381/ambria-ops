-- A Function Add-on (event_addons) can now carry one photo of the actual
-- item/work added (e.g. a photo of the extra fog machine or centerpiece),
-- same as a receipt image elsewhere in this app -- stored in the shared
-- `images` bucket, path only (no direct grants on the table itself, same
-- as every other column here; all access already goes through the three
-- RPCs below).
ALTER TABLE public.event_addons ADD COLUMN IF NOT EXISTS image_path text;

-- fn_add_event_addon/fn_update_event_addon gain a new trailing p_image_path
-- param -- a different signature than the live one (00288), so the old
-- 6-arg overload is dropped rather than left to linger as a second,
-- reason-less/image-less path (same reasoning 00241 already used when it
-- dropped fn_delete_event_addon's 1-arg form).
DROP FUNCTION IF EXISTS public.fn_add_event_addon(bigint, text, numeric, bigint, bigint, text);
DROP FUNCTION IF EXISTS public.fn_update_event_addon(bigint, text, numeric, bigint, bigint, text);

CREATE OR REPLACE FUNCTION public.fn_add_event_addon(
  p_event_id bigint, p_name text, p_qty numeric, p_rate_paise bigint,
  p_amount_paise bigint, p_description text DEFAULT NULL::text,
  p_image_path text DEFAULT NULL::text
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

  INSERT INTO public.event_addons (event_id, name, qty, rate_paise, amount_paise, description, image_path, created_by)
  VALUES (p_event_id, btrim(p_name), p_qty, p_rate_paise, p_amount_paise, btrim(p_description), NULLIF(btrim(COALESCE(p_image_path, '')), ''), auth.uid())
  RETURNING id INTO v_id;

  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = p_event_id AND tally_entered_by IS NOT NULL;

  RETURN v_id;
END;
$function$;

-- p_remove_image lets the client explicitly clear a previously-set image
-- without having to re-upload anything; p_image_path (non-null) always
-- means "replace with this"; both omitted means "leave the existing image
-- alone" -- the one case this signature can't express is "I have no new
-- file AND no existing image to keep", which needs no expression at all.
CREATE OR REPLACE FUNCTION public.fn_update_event_addon(
  p_addon_id bigint, p_name text, p_qty numeric, p_rate_paise bigint,
  p_amount_paise bigint, p_description text DEFAULT NULL::text,
  p_image_path text DEFAULT NULL::text, p_remove_image boolean DEFAULT false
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
      image_path = CASE WHEN p_remove_image THEN NULL WHEN p_image_path IS NOT NULL THEN p_image_path ELSE image_path END,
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

REVOKE ALL ON FUNCTION public.fn_add_event_addon(bigint, text, numeric, bigint, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_add_event_addon(bigint, text, numeric, bigint, bigint, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_update_event_addon(bigint, text, numeric, bigint, bigint, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_update_event_addon(bigint, text, numeric, bigint, bigint, text, text, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
