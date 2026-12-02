-- "Wallet Matched" checkpoint: a zero-amount row finance can drop into a
-- wallet's transaction history to mark "everything up to here is
-- reconciled" -- purely a visual separator in a long transaction list,
-- never a real money movement (no wallets.balance_paise change, no
-- wallet_transactions row at all). The client merges these rows into the
-- same timeline it already renders wallet_transactions in, sorted by
-- created_at like any other entry.
--
-- Multiple markers accumulate over time (finance may reconcile weekly), each
-- one its own checkpoint rather than a single row that gets moved forward.
CREATE TABLE public.wallet_reconciliation_markers (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  created_by uuid NOT NULL DEFAULT auth.uid() REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid REFERENCES public.profiles(id)
);
ALTER TABLE public.wallet_reconciliation_markers ENABLE ROW LEVEL SECURITY;
-- Direct writes denied, same as wallet_transactions/other_income_entries --
-- everything goes through the two functions below.
CREATE POLICY wrm_deny_write ON public.wallet_reconciliation_markers FOR ALL USING (false) WITH CHECK (false);
-- Same visibility shape as other_income_entries' own oie_select: see your
-- own wallet's markers, or anyone fn_can_view_user already says you can see.
CREATE POLICY wrm_select ON public.wallet_reconciliation_markers FOR SELECT USING (
  user_id = auth.uid() OR fn_can_view_user(user_id)
);

CREATE OR REPLACE FUNCTION public.fn_add_wallet_matched_marker(p_user_id uuid)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_id bigint;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('finance.wallet.mark_matched') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id) THEN
    RAISE EXCEPTION 'user not found';
  END IF;

  INSERT INTO public.wallet_reconciliation_markers (user_id, created_by)
  VALUES (p_user_id, auth.uid())
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

-- Same undo rule as fn_toggle_wallet_check2 (00124): the person who added
-- the marker, or admin/auditor, can remove it -- soft-deleted, not a hard
-- delete, so a mistaken removal is itself recoverable by an admin.
CREATE OR REPLACE FUNCTION public.fn_delete_wallet_matched_marker(p_marker_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_role text;
  v_created_by uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('finance.wallet.mark_matched') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT created_by INTO v_created_by
  FROM public.wallet_reconciliation_markers
  WHERE id = p_marker_id AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'marker not found';
  END IF;

  v_role := user_role();
  IF v_created_by <> auth.uid() AND v_role NOT IN ('admin', 'auditor') THEN
    RAISE EXCEPTION 'only the person who added this marker can remove it';
  END IF;

  UPDATE public.wallet_reconciliation_markers
  SET deleted_at = now(), deleted_by = auth.uid()
  WHERE id = p_marker_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_add_wallet_matched_marker(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_add_wallet_matched_marker(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_delete_wallet_matched_marker(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_delete_wallet_matched_marker(bigint) TO authenticated;

NOTIFY pgrst, 'reload schema';
