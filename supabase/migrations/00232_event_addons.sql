-- Function Add-on: a simple line-item charge (name/qty/rate/amount/
-- description) tagged to one specific function/event -- e.g. an extra fog
-- machine or last-minute centerpiece add, not a whole separate Decor/
-- Entertainment contract (that's manual_addon_contract_no, a different
-- mechanism entirely: a full linked LMS contract with its own balance).
-- This is just money owed on top of the contract's own LMS-agreed figures,
-- which ContractList.jsx folds into its Total Deal/Balance the same way it
-- already folds in a linked add-on contract's package amount -- client-side
-- addition on top of fn_event_group_balance's output, never written into
-- events.agreed_cash_paise itself (that's LMS-synced and would get
-- overwritten on the next sync).
CREATE TABLE public.event_addons (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES public.events(id),
  name text NOT NULL,
  qty numeric NOT NULL CHECK (qty > 0),
  rate_paise bigint NOT NULL CHECK (rate_paise >= 0),
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  description text,
  created_by uuid NOT NULL DEFAULT auth.uid() REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES public.profiles(id),
  updated_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid REFERENCES public.profiles(id)
);
-- Every read filters on event_id (the on-screen pool fetch, the print's
-- fresh fetch, fn_merge_events' repoint below).
CREATE INDEX event_addons_event_id_idx ON public.event_addons(event_id);
ALTER TABLE public.event_addons ENABLE ROW LEVEL SECURITY;
-- Direct writes denied -- everything goes through the three functions below.
CREATE POLICY ea_deny_write ON public.event_addons FOR ALL USING (false) WITH CHECK (false);
-- Same broad-read shape as other per-event reference rows this app already
-- shows regardless of who's viewing (events_safe itself has no per-row
-- visibility restriction beyond the cancelled filter) -- anyone who can see
-- the function can see what's been added to it.
CREATE POLICY ea_select ON public.event_addons FOR SELECT USING (true);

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
  IF p_rate_paise IS NULL OR p_rate_paise < 0 THEN
    RAISE EXCEPTION 'fn_add_event_addon: rate cannot be negative';
  END IF;
  IF p_amount_paise IS NULL OR p_amount_paise < 0 THEN
    RAISE EXCEPTION 'fn_add_event_addon: amount cannot be negative';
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
  IF p_rate_paise IS NULL OR p_rate_paise < 0 THEN
    RAISE EXCEPTION 'fn_update_event_addon: rate cannot be negative';
  END IF;
  IF p_amount_paise IS NULL OR p_amount_paise < 0 THEN
    RAISE EXCEPTION 'fn_update_event_addon: amount cannot be negative';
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

CREATE OR REPLACE FUNCTION public.fn_delete_event_addon(p_addon_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('events.list.addon') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  UPDATE public.event_addons
  SET deleted_at = now(), deleted_by = auth.uid()
  WHERE id = p_addon_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fn_delete_event_addon: add-on % not found', p_addon_id;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_add_event_addon(bigint, text, numeric, bigint, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_add_event_addon(bigint, text, numeric, bigint, bigint, text) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_update_event_addon(bigint, text, numeric, bigint, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_update_event_addon(bigint, text, numeric, bigint, bigint, text) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_delete_event_addon(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_delete_event_addon(bigint) TO authenticated;

NOTIFY pgrst, 'reload schema';
